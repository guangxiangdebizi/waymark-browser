import { readFileSync, writeFileSync } from 'node:fs';
import { usage } from '../../src/errors.js';
import { parseStep, type Step } from './actionSchema.js';
import { armById, type ArmSpec } from './arms.js';
import { sha256 } from './ledger.js';
import { BATCH_MAX_STEPS } from './protocol.js';

/**
 * Replay library for arm L3. Scripts are captured from verified successful attempts (never written by hand), frozen
 * into one file whose SHA-256 goes into the run manifest, and only looked up during the run. Steps are validated with
 * the shared action schema when captured, when the library is loaded and when a script runs, with the values it got.
 *
 * VALIDITY (issue #147). Question: does a script do its work on values it was not learned from? Every entry says what is
 * known, and only evidence changes it:
 * - connectivity-only: captured from one task and its values, or learned from several and not yet tried on others. It
 *   shows that the replay path works, not that a script transfers.
 * - held-out-transfer: learned from several instances of a task (libraryInduce.ts), then run once in an ordinary L3 run
 *   on an instance with values none of the sources had, by nothing but the script, and judged a strict success by the
 *   verifier that judged the sources (libraryFreeze.ts). The runs, attempts, records and verdicts are named in the entry.
 * - transfer-failed: tried like that and failed. Kept in the file as evidence, never offered to a model.
 * A file is as good as its weakest usable script; one without a usable script is `no-scripts` (L3 then works as L2).
 */

export interface ScriptStep { kind: string; [key: string]: unknown }

/** One verified attempt: which run and dataset, its cell and task, its record and the verdict on it, and who judged. */
export interface AttemptSource { run: string; source_root?: string; cell: string; benchmark: string; task_id: string; attempt_id: string; verdict_id: string; index_sha256?: string; verifier_version?: string }

/** One attempt on held-out values. `transferred` needs all of it; `not_tried` says nothing about the script. */
export interface TransferCheck extends AttemptSource { result: 'transferred' | 'failed' | 'not_tried'; reason: string | null }

export type EntryValidity = 'connectivity-only' | 'held-out-transfer' | 'transfer-failed';
export type LibraryValidity = 'connectivity-only' | 'held-out-transfer' | 'no-scripts';

export interface ScriptEntry {
  name: string;
  /** The task family it was learned for (taskInstances.ts); null: one task's own script. */
  family: string | null;
  /** The task text, with {{input}} where the instances differ. */
  description: string;
  /** What a run of it has to be given; {{input}} in a step stands for one of them. */
  inputs: string[];
  steps: ScriptStep[];
  sources: AttemptSource[];
  validity: EntryValidity;
  transfer: TransferCheck[];
}

export interface LibraryFile {
  schema: 'wm-ablation-library/2';
  frozen_at: string;
  validity: LibraryValidity;
  entries: ScriptEntry[];
  /** Families no script was learned for, and why (part of the result: how much can be reused at all). */
  refused: Array<{ family: string; reason: string }>;
  /** The candidate file these entries were tried from (its digest is in the validation run's record). */
  candidates_sha256: string | null;
}

export interface FrozenLibrary { file: LibraryFile; sha256: string; path: string }

/** Captured action specs of one attempt (with values; kept out of the ledger, in captures/). */
/** start: the task's start path (with id and intent it gives the task version the environment witnessed, review r7 §2.5). */
/** origins: the attempt's own entry addresses, which differ in every lease. */
export interface CaptureRow { attempt_id: string; cell: string; task_id: string; intent: string; start?: string; origins?: string[]; actions: Array<{ tool: string; args: Record<string, unknown>; ok: boolean }> }

const ACTION_TOOLS = new Set(['act', 'batch', 'navigate']);
const REPLAY_ARM = () => armById('L3');

export const INPUT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const SLOT = /\{\{([^{}]*)\}\}/g;

/** Every {{input}} in a step, in any of its fields. */
export function slotsIn(value: unknown): string[] {
  if (typeof value === 'string') return [...value.matchAll(SLOT)].map(m => m[1]);
  return value && typeof value === 'object' ? Object.values(value).flatMap(slotsIn) : [];
}

/** A step with its inputs filled in: one pass, so a value is never read for inputs again. */
function fill<T>(value: T, given: Readonly<Record<string, string>>): T {
  if (typeof value === 'string') return value.replace(SLOT, (_, name: string) => given[name]) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, given)])) as T;
}

export function validateSteps(steps: readonly unknown[], arm: ArmSpec, where: string): Step[] {
  if (!steps.length || steps.length > BATCH_MAX_STEPS) throw new Error(`${where}: a script has 1 to ${BATCH_MAX_STEPS} steps`);
  return steps.map((step, i) => parseStep(arm, step, `${where} step ${i}`));
}

/** An address of the attempt's own entry as a path: the entry is another one in every lease. */
const local = (value: unknown, origins: readonly string[]): unknown => {
  const origin = typeof value === 'string' ? origins.find(o => value === o || value.startsWith(`${o}/`)) : undefined;
  return origin === undefined ? value : (value as string).slice(origin.length) || '/';
};

/** Turns the executed actions of one attempt into replay steps, or says why it cannot be replayed. */
export function stepsFromCapture(capture: CaptureRow): { steps?: ScriptStep[]; reason?: string } {
  if (capture.actions.some(action => !action.ok)) return { reason: 'the attempt had a failed or refused call; its side effects cannot be rebuilt from the successful calls alone' };
  const steps: ScriptStep[] = [], origins = capture.origins ?? [];
  for (const action of capture.actions) {
    if (!ACTION_TOOLS.has(action.tool)) continue;
    if (action.tool === 'navigate') steps.push({ kind: 'navigate', url: action.args.url });
    else if (action.tool === 'act') steps.push({ ...(action.args as ScriptStep) });
    else steps.push(...((action.args.steps ?? []) as ScriptStep[]));
  }
  if (!steps.length) return { reason: 'no actions' };
  if (steps.some(step => step.ref !== undefined)) return { reason: 'uses snapshot refs, which do not survive a reload' };
  if (steps.some(step => slotsIn(step).length)) return { reason: 'a value of the attempt looks like an input ({{...}})' };
  const own = steps.map(step => {
    const expect = step.expect as { url?: unknown } | undefined;
    return { ...step, ...(step.url !== undefined ? { url: local(step.url, origins) } : {}), ...(expect?.url !== undefined ? { expect: { ...expect, url: local(expect.url, origins) } } : {}) };
  });
  try { validateSteps(own, REPLAY_ARM(), 'capture'); } catch (err) { return { reason: (err as Error).message }; }
  return { steps: own };
}

const usable = (entry: ScriptEntry) => entry.validity !== 'transfer-failed';

export function validityOf(entries: readonly ScriptEntry[]): LibraryValidity {
  const offered = entries.filter(usable);
  return !offered.length ? 'no-scripts' : offered.every(e => e.validity === 'held-out-transfer') ? 'held-out-transfer' : 'connectivity-only';
}

/** Why this file cannot be a frozen library: the same rules when it is written and when it is read. */
function libraryProblems(file: LibraryFile): string | null {
  const names = new Set<string>();
  for (const e of file.entries) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(e.name)) return `Script name ${e.name} is not valid`;
    if (names.has(e.name)) return `Duplicate script ${e.name}`;
    names.add(e.name);
    validateSteps(e.steps, REPLAY_ARM(), `script ${e.name}`);
    if (e.inputs.some(name => !INPUT_NAME.test(name)) || new Set(e.inputs).size !== e.inputs.length) return `script ${e.name}: input names`;
    const used = new Set(slotsIn(e.steps)), unknown = [...used].filter(name => !e.inputs.includes(name)), idle = e.inputs.filter(name => !used.has(name));
    if (unknown.length || idle.length) return `script ${e.name}: its steps use ${unknown.join(', ') || 'no'} undeclared input(s) and leave ${idle.join(', ') || 'none'} unused`;
    const passed = e.transfer.filter(t => t.result === 'transferred').length, failed = e.transfer.filter(t => t.result === 'failed').length;
    const earned: EntryValidity = failed ? 'transfer-failed' : passed && e.inputs.length ? 'held-out-transfer' : 'connectivity-only';
    if (e.validity !== earned) return `script ${e.name} says ${e.validity}; its evidence (${passed} transferred, ${failed} failed, ${e.inputs.length} input(s)) says ${earned}`;
  }
  return file.validity === validityOf(file.entries) ? null : `the library says ${file.validity}, its scripts say ${validityOf(file.entries)}`;
}

export function freezeLibrary(entries: ScriptEntry[], path: string, extra: Partial<Pick<LibraryFile, 'refused' | 'candidates_sha256'>> = {}): FrozenLibrary {
  const file: LibraryFile = { schema: 'wm-ablation-library/2', frozen_at: new Date().toISOString(), validity: validityOf(entries), entries, refused: extra.refused ?? [], candidates_sha256: extra.candidates_sha256 ?? null };
  const problem = libraryProblems(file);
  if (problem) throw new Error(problem);
  const text = JSON.stringify(file, null, 2) + '\n';
  writeFileSync(path, text, { flag: 'wx' });
  return { file, sha256: sha256(text), path };
}

export function loadLibrary(path: string, expectedSha?: string): FrozenLibrary {
  const text = readFileSync(path, 'utf8');
  const digest = sha256(text);
  if (expectedSha && digest !== expectedSha) throw new Error(`Library ${path} changed after it was frozen (sha256 ${digest}, manifest ${expectedSha})`);
  const file = JSON.parse(text) as LibraryFile;
  if (file.schema !== 'wm-ablation-library/2') throw new Error(`${path} is not a frozen replay library (wm-ablation-library/2); freeze it again from its source run`);
  const problem = libraryProblems(file);
  if (problem) throw new Error(`${path} is not a frozen replay library: ${problem}`);
  return { file, sha256: digest, path };
}

/** What the run record keeps of a library: whether its scripts transfer, and every task it was learned or tried on (benchmark/task). */
export interface LibraryRecord { sha256: string; path: string; validity: LibraryValidity; scripts: Record<string, EntryValidity>; learned_on: string[] }

export function libraryRecord(library: FrozenLibrary): LibraryRecord {
  const { entries } = library.file;
  return { sha256: library.sha256, path: library.path, validity: library.file.validity, scripts: Object.fromEntries(entries.map(e => [e.name, e.validity])), learned_on: [...new Set(entries.flatMap(e => [...e.sources, ...e.transfer]).map(s => `${s.benchmark}/${s.task_id}`))].sort() };
}

/** Name under which a script is stored (naming only; nothing looks scripts up by task id). */
export function scriptName(of: string): string {
  return of.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
}

/** A script as the executor gets it: nothing about where it came from or what counts as success. */
export interface OfferedScript { name: string; description: string; inputs: string[]; steps: ScriptStep[] }

/** What the replay tool can see: names, descriptions, inputs and step counts. Nothing about expected outcomes. */
export class LibraryView {
  constructor(private readonly scripts: readonly OfferedScript[] = []) {}

  static of(library: FrozenLibrary | undefined): LibraryView {
    return new LibraryView((library?.file.entries ?? []).filter(usable).map(({ name, description, inputs, steps }) => ({ name, description, inputs, steps })));
  }

  offered(): readonly OfferedScript[] { return this.scripts; }

  list(): Array<{ name: string; description: string; inputs?: string[]; steps: number }> {
    return this.scripts.map(s => ({ name: s.name, description: s.description, ...(s.inputs.length ? { inputs: s.inputs } : {}), steps: s.steps.length }));
  }

  /** The script's steps with the given values, validated for this arm; undefined when there is no such script. */
  steps(name: string, arm: ArmSpec, params: Readonly<Record<string, string>> = {}): Step[] | undefined {
    const script = this.scripts.find(item => item.name === name);
    if (!script) return undefined;
    const missing = script.inputs.filter(input => params[input] === undefined), unknown = Object.keys(params).filter(input => !script.inputs.includes(input));
    if (missing.length || unknown.length) throw usage(`replay run ${name}: ${missing.length ? `params lacks ${missing.join(', ')}` : ''}${missing.length && unknown.length ? '; ' : ''}${unknown.length ? `${unknown.join(', ')} is no input of it` : ''}. It takes ${script.inputs.join(', ') || 'no params'}.`);
    return validateSteps(script.steps.map(step => fill(step, params)), arm, `script ${name}`);
  }
}
