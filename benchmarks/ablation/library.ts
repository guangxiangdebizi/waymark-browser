import { readFileSync, writeFileSync } from 'node:fs';
import { parseStep, type Step } from './actionSchema.js';
import { armById, type ArmSpec } from './arms.js';
import { sha256 } from './ledger.js';
import { BATCH_MAX_STEPS } from './protocol.js';

/**
 * Replay library for arm L3. Scripts are captured from verified successful attempts (never written by hand), frozen
 * into one file whose SHA-256 goes into the run manifest, and only looked up during the run. Steps are validated with
 * the shared action schema when captured, when the library is loaded and when a script runs.
 *
 * VALIDITY: this package captures a script from the same task with the same values and replays it on that task. That
 * is a connectivity test of the replay path, not evidence that a script transfers to new tasks or values; every entry
 * says so (validity "connectivity-only") and every summary with an L3 arm says so. Real induction is issue #147.
 */

export interface ScriptStep { kind: string; [key: string]: unknown }

export interface ScriptEntry {
  name: string;
  task_id: string;
  description: string;
  steps: ScriptStep[];
  /** Review r6 §1: index_sha256 (the attempt record the verdict was decided on) and source_root (the verified dataset) at freeze. */
  captured_from: { run: string; cell: string; attempt_id: string; verdict_id: string; index_sha256?: string; source_root?: string };
  validity?: 'connectivity-only';
}

export interface LibraryFile { schema: 'wm-ablation-library/1'; frozen_at: string; validity?: 'connectivity-only'; entries: ScriptEntry[] }

export interface FrozenLibrary { file: LibraryFile; sha256: string; path: string }

/** Captured action specs of one attempt (with values; kept out of the ledger, in captures/). */
/** start: the task's start path (with id and intent it gives the task version the environment witnessed, review r7 §2.5). */
export interface CaptureRow { attempt_id: string; cell: string; task_id: string; intent: string; start?: string; actions: Array<{ tool: string; args: Record<string, unknown>; ok: boolean }> }

const ACTION_TOOLS = new Set(['act', 'batch', 'navigate']);
const REPLAY_ARM = () => armById('L3');

function validate(steps: readonly unknown[], arm: ArmSpec, where: string): Step[] {
  if (!steps.length || steps.length > BATCH_MAX_STEPS) throw new Error(`${where}: a script has 1 to ${BATCH_MAX_STEPS} steps`);
  return steps.map((step, i) => parseStep(arm, step, `${where} step ${i}`));
}

/** Turns the executed actions of one attempt into replay steps, or says why it cannot be replayed. */
export function stepsFromCapture(capture: CaptureRow): { steps?: ScriptStep[]; reason?: string } {
  if (capture.actions.some(action => !action.ok)) return { reason: 'the attempt had a failed or refused call; its side effects cannot be rebuilt from the successful calls alone' };
  const steps: ScriptStep[] = [];
  for (const action of capture.actions) {
    if (!ACTION_TOOLS.has(action.tool)) continue;
    if (action.tool === 'navigate') steps.push({ kind: 'navigate', url: action.args.url });
    else if (action.tool === 'act') steps.push({ ...(action.args as ScriptStep) });
    else steps.push(...((action.args.steps ?? []) as ScriptStep[]));
  }
  if (!steps.length) return { reason: 'no actions' };
  if (steps.some(step => step.ref !== undefined)) return { reason: 'uses snapshot refs, which do not survive a reload' };
  try { validate(steps, REPLAY_ARM(), 'capture'); } catch (err) { return { reason: (err as Error).message }; }
  return { steps };
}

export function freezeLibrary(entries: ScriptEntry[], path: string): FrozenLibrary {
  const names = new Set<string>();
  for (const entry of entries) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(entry.name)) throw new Error(`Script name ${entry.name} is not valid`);
    if (names.has(entry.name)) throw new Error(`Duplicate script ${entry.name}`);
    names.add(entry.name);
    validate(entry.steps, REPLAY_ARM(), `script ${entry.name}`);
  }
  const file: LibraryFile = { schema: 'wm-ablation-library/1', frozen_at: new Date().toISOString(), validity: 'connectivity-only', entries: entries.map(entry => ({ ...entry, validity: 'connectivity-only' })) };
  const text = JSON.stringify(file, null, 2) + '\n';
  writeFileSync(path, text, { flag: 'wx' });
  return { file, sha256: sha256(text), path };
}

export function loadLibrary(path: string, expectedSha?: string): FrozenLibrary {
  const text = readFileSync(path, 'utf8');
  const digest = sha256(text);
  if (expectedSha && digest !== expectedSha) throw new Error(`Library ${path} changed after it was frozen (sha256 ${digest}, manifest ${expectedSha})`);
  const file = JSON.parse(text) as LibraryFile;
  if (file.schema !== 'wm-ablation-library/1') throw new Error(`${path} is not a frozen replay library`);
  for (const entry of file.entries) validate(entry.steps, REPLAY_ARM(), `script ${entry.name}`);
  return { file, sha256: digest, path };
}

/** Name under which a capture stores a task's script (naming only; nothing looks scripts up by task id). */
export function scriptName(taskId: string): string {
  return `task-${taskId}`.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
}

/** What the replay tool can see: names, descriptions and step counts. Nothing about expected outcomes. */
export class LibraryView {
  constructor(private readonly library: FrozenLibrary | undefined) {}
  list(): Array<{ name: string; description: string; steps: number }> {
    return (this.library?.file.entries ?? []).map(entry => ({ name: entry.name, description: entry.description, steps: entry.steps.length }));
  }
  /** The script's steps validated for this arm, or undefined when there is no such script. */
  steps(name: string, arm: ArmSpec): Step[] | undefined {
    const entry = this.library?.file.entries.find(item => item.name === name);
    return entry ? validate(entry.steps, arm, `script ${name}`) : undefined;
  }
  get validity(): string | null { return this.library ? 'connectivity-only' : null; }
}
