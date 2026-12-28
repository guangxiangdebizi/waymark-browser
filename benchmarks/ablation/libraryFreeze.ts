import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { argsCommitment } from './agent.js';
import { canonicalSha256 } from './canonical.js';
import { readSnapshot } from './dataset.js';
import { readRows } from './ledger.js';
import { freezeLibrary, scriptName, stepsFromCapture, type CaptureRow, type FrozenLibrary, type ScriptEntry } from './library.js';
import { verifySnapshot, type VerifiedDataset } from './verifyLedger.js';

/**
 * Review r6 §1: a replay library is frozen only from a source run that verifies as publishable at freeze time, and
 * every capture is checked again against that verified dataset, not trusted from the capture file:
 * - its attempt's sealed verdict is the capture's verdict, a strict success, neither integrity nor infrastructure,
 *   decided on the attempt record digest the capture names;
 * - the attempt's call rows hold no refused or failed call, and their tools are exactly the captured calls in order;
 * - one script per task, the first eligible capture in plan order then attempt order (deterministic);
 * - the entry names the source run's dataset root and the attempt record digest.
 */

export type CaptureFile = CaptureRow & { verdict_id: string; index_sha256?: string };

export interface CaptureCheck { attempt_id: string; cell: string; ok: boolean; reason: string | null }

export function checkCapture(ds: VerifiedDataset, capture: CaptureFile): string | null {
  const verdict = ds.shards.flatMap(s => s.verdicts).find(v => v.verdict_id === capture.verdict_id);
  if (!verdict || verdict.attempt_id !== capture.attempt_id || verdict.cell !== capture.cell) return 'its verdict is not in the verified dataset for this attempt';
  if (!verdict.success || verdict.integrity || verdict.infrastructure) return 'its verdict is not a strict success on evidence that held together';
  if (!capture.index_sha256 || verdict.index_sha256 !== capture.index_sha256) return 'the verdict was decided on another attempt record than the capture names';
  const seal = ds.shards.flatMap(s => s.attempts).find(r => r.type === 'cell_sealed' && r.cell === capture.cell);
  if (!seal || seal.type !== 'cell_sealed' || seal.verdict_id !== capture.verdict_id) return 'its cell is not sealed on this verdict';
  const calls = ds.shards.flatMap(s => s.actions).filter(r => r.type === 'call' && r.attempt_id === capture.attempt_id);
  if (calls.some(r => r.refused || r.ok !== true)) return 'the attempt has a refused or failed call';
  const executed = calls.filter(r => r.tool !== 'done');
  const tools = executed.map(r => String(r.tool));
  if (JSON.stringify(tools) !== JSON.stringify(capture.actions.map(a => a.tool))) return 'the captured calls are not the calls in the ledger';
  // Review r7 §2.5: the task is the cell's, its version the one the environment witnessed, and every call's full
  // parameters (values and step order included) hash to the commitment its call row made when it ran.
  const cell = ds.plan?.cells.find(c => c.key === capture.cell);
  if (!cell || cell.coords.task_id !== capture.task_id) return 'the capture names another task than its cell';
  const env = ds.shards.map(s => s.records.get(capture.attempt_id)?.env).find(Boolean);
  if (!env || capture.start === undefined || env.witness.task_version !== canonicalSha256({ id: capture.task_id, intent: capture.intent, start: capture.start })) return 'the capture\'s task (id, intent, start) is not the task version the environment witnessed';
  const mismatch = executed.findIndex((row, i) => row.args_sha256 !== argsCommitment(capture.attempt_id, capture.actions[i].args));
  if (mismatch >= 0) return `call ${mismatch}: the captured parameters are not the parameters that were executed`;
  return null;
}

export function libraryFromRun(from: string, out: string): { library: FrozenLibrary; checks: CaptureCheck[] } {
  const ds = verifySnapshot(readSnapshot(from), 'publishable');
  if (!ds.ok) throw new Error(`source run ${from} does not verify as publishable (${ds.problems.length} problem(s), e.g. ${ds.problems[0]}); no library frozen`);
  const dir = join(from, 'captures');
  const rows = existsSync(dir) ? readdirSync(dir).sort().flatMap(file => readRows<CaptureFile>(join(dir, file)).rows) : [];
  const order = new Map((ds.plan?.cells ?? []).map(cell => [cell.key, cell.order]));
  const attemptOrder = new Map(ds.shards.flatMap(s => s.attempts.filter(r => r.type === 'attempt_started').map((r, i) => [r.attempt_id, i] as const)));
  rows.sort((a, b) => (order.get(a.cell) ?? Infinity) - (order.get(b.cell) ?? Infinity) || (attemptOrder.get(a.attempt_id) ?? 0) - (attemptOrder.get(b.attempt_id) ?? 0));
  const entries = new Map<string, ScriptEntry>(), checks: CaptureCheck[] = [];
  for (const row of rows) {
    const name = scriptName(row.task_id);
    let reason = checkCapture(ds, row);
    const built = reason ? {} : stepsFromCapture(row);
    reason ??= built.reason ?? null;
    checks.push({ attempt_id: row.attempt_id, cell: row.cell, ok: !reason, reason });
    if (reason || entries.has(name)) continue;
    entries.set(name, {
      name, task_id: row.task_id, description: row.intent.slice(0, 200), steps: built.steps as ScriptEntry['steps'],
      captured_from: { run: ds.run?.run_id ?? from, cell: row.cell, attempt_id: row.attempt_id, verdict_id: row.verdict_id, index_sha256: row.index_sha256!, source_root: ds.root_sha256 }
    });
  }
  return { library: freezeLibrary([...entries.values()], out), checks };
}
