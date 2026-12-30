import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { argsCommitment } from './agent.js';
import { armById } from './arms.js';
import { canonicalSha256 } from './canonical.js';
import { readSnapshot } from './dataset.js';
import { readRows } from './ledger.js';
import { freezeLibrary, loadLibrary, scriptName, stepsFromCapture, type AttemptSource, type CaptureRow, type FrozenLibrary, type LibraryFile, type ScriptEntry, type TransferCheck } from './library.js';
import { induce, MIN_SOURCES } from './libraryInduce.js';
import { instanceOf } from './taskInstances.js';
import { verifySnapshot, type VerifiedDataset } from './verifyLedger.js';

/**
 * Review r6 §1: a replay library is frozen only from a source run that verifies as publishable at freeze time, and
 * every capture is checked again against that verified dataset, not trusted from the capture file:
 * - its attempt's sealed verdict is the capture's verdict, a strict success, neither integrity nor infrastructure,
 *   decided on the attempt record digest the capture names;
 * - the attempt's call rows hold no refused or failed call, and their tools are exactly the captured calls in order;
 * - one script per task family, learned from the first MIN_SOURCES eligible captures of different instances in plan
 *   order then attempt order (deterministic; libraryInduce.ts), or none, with the reason; a task without a family keeps
 *   its own script, from its first eligible capture;
 * - the entry names the source runs' dataset roots, the attempt records and verdicts, and the verifier that judged them.
 *
 * Issue #147, held-out transfer (validateTransfer): a learned script earns `held-out-transfer` only from an ordinary L3
 * run with the candidate file as its library, verified as publishable, in which an attempt at another instance of the
 * family - no value of it in any source - ran the script with exactly the values of its task text, the script did every
 * browser action of the attempt and stopped nowhere, and the same verifier judged the end state a strict success.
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

/** The attempt a verdict was decided on, as the entry names it. */
function sourceOf(ds: VerifiedDataset, run: string, cell: { key: string; coords: { benchmark: string; task_id: string } }, verdict_id: string): AttemptSource {
  const verdict = ds.shards.flatMap(s => s.verdicts).find(v => v.verdict_id === verdict_id)!;
  return { run: ds.run?.run_id ?? run, source_root: ds.root_sha256, cell: cell.key, benchmark: cell.coords.benchmark, task_id: cell.coords.task_id, attempt_id: verdict.attempt_id, verdict_id, index_sha256: verdict.index_sha256, verifier_version: verdict.verifier_version };
}

const verified = (runDir: string, what: string): VerifiedDataset => {
  const ds = verifySnapshot(readSnapshot(runDir), 'publishable');
  if (!ds.ok) throw new Error(`${what} ${runDir} does not verify as publishable (${ds.problems.length} problem(s), e.g. ${ds.problems[0]}); no library frozen`);
  return ds;
};

export function libraryFromRun(from: string, out: string): { library: FrozenLibrary; checks: CaptureCheck[] } {
  const ds = verified(from, 'source run');
  const dir = join(from, 'captures');
  const rows = existsSync(dir) ? readdirSync(dir).sort().flatMap(file => readRows<CaptureFile>(join(dir, file)).rows) : [];
  const cells = new Map((ds.plan?.cells ?? []).map(cell => [cell.key, cell]));
  const attemptOrder = new Map(ds.shards.flatMap(s => s.attempts.filter(r => r.type === 'attempt_started').map((r, i) => [r.attempt_id, i] as const)));
  rows.sort((a, b) => (cells.get(a.cell)?.order ?? Infinity) - (cells.get(b.cell)?.order ?? Infinity) || (attemptOrder.get(a.attempt_id) ?? 0) - (attemptOrder.get(b.attempt_id) ?? 0));
  const own = new Map<string, ScriptEntry>(), families = new Map<string, Array<{ row: CaptureFile; steps: ScriptEntry['steps']; inputs: Readonly<Record<string, string>> }>>(), checks: CaptureCheck[] = [];
  for (const row of rows) {
    let reason = checkCapture(ds, row);
    const built = reason ? {} : stepsFromCapture(row);
    reason ??= built.reason ?? null;
    checks.push({ attempt_id: row.attempt_id, cell: row.cell, ok: !reason, reason });
    // The family is the benchmark's own statement about the task the verified cell names, never the capture file's.
    const instance = instanceOf(cells.get(row.cell)?.coords.benchmark ?? '', row.task_id);
    if (instance && !families.has(instance.family)) families.set(instance.family, []);
    if (reason) continue;
    const steps = built.steps as ScriptEntry['steps'];
    if (instance) { const got = families.get(instance.family)!; if (!got.some(s => s.row.task_id === row.task_id)) got.push({ row, steps, inputs: instance.inputs }); continue; }
    const name = scriptName(`task-${row.task_id}`);
    if (!own.has(name)) own.set(name, { name, family: null, description: row.intent.slice(0, 400), inputs: [], steps, sources: [sourceOf(ds, from, cells.get(row.cell)!, row.verdict_id)], validity: 'connectivity-only', transfer: [] });
  }
  const refused: LibraryFile['refused'] = [];
  for (const [family, all] of families) {
    const from3 = all.slice(0, MIN_SOURCES), learned = induce(from3.map(s => ({ intent: s.row.intent, inputs: s.inputs, steps: s.steps })));
    if ('reason' in learned) { refused.push({ family, reason: learned.reason }); continue; }
    const name = scriptName(family);
    own.set(name, { name, family, ...learned, sources: from3.map(s => sourceOf(ds, from, cells.get(s.row.cell)!, s.row.verdict_id)), validity: 'connectivity-only', transfer: [] });
  }
  return { library: freezeLibrary([...own.values()], out, { refused }), checks };
}

/** What one L3 attempt at a task of the script's family says about the script. */
function checkTransfer(ds: VerifiedDataset, runDir: string, entry: ScriptEntry, cell: { key: string; coords: { benchmark: string; task_id: string } }): TransferCheck {
  const { benchmark, task_id } = cell.coords, inputs = instanceOf(benchmark, task_id)!.inputs;
  const seal = ds.shards.flatMap(s => s.attempts).find(r => r.type === 'cell_sealed' && r.cell === cell.key);
  if (!seal || seal.type !== 'cell_sealed') throw new Error(`cell ${cell.key} is not sealed`); // a publishable run has none
  const source = sourceOf(ds, runDir, cell, seal.verdict_id), verdict = ds.shards.flatMap(s => s.verdicts).find(v => v.verdict_id === seal.verdict_id)!;
  const said = (result: TransferCheck['result'], reason: string | null): TransferCheck => ({ ...source, result, reason });
  const seen = entry.sources.find(s => s.task_id === task_id || Object.entries(instanceOf(s.benchmark, s.task_id)?.inputs ?? {}).some(([name, value]) => inputs[name] === value));
  if (seen) return said('not_tried', `not held out: it shares a value with source task ${seen.task_id}`);
  if (entry.sources.some(s => s.verifier_version !== verdict.verifier_version)) return said('not_tried', 'judged by another verifier than the sources');
  if (verdict.integrity || verdict.infrastructure || verdict.business === 'not_judgeable') return said('not_tried', `not judgeable: ${verdict.reason.slice(0, 200)}`);
  const calls = ds.shards.flatMap(s => s.actions).filter(r => r.type === 'call' && r.attempt_id === verdict.attempt_id);
  const runs = calls.filter(r => r.tool === 'replay' && (r.args as { action?: string; script?: string } | undefined)?.action === 'run' && !r.refused);
  if (!runs.some(r => (r.args as { script?: string }).script === entry.name)) return said('not_tried', 'the attempt never ran the script');
  const params = Object.fromEntries(entry.inputs.map(name => [name, inputs[name]]));
  const wanted = argsCommitment(verdict.attempt_id, { action: 'run', name: entry.name, params }), replay = runs.find(r => r.args_sha256 === wanted);
  if (!replay) return said('not_tried', 'the script ran with other values than the task states');
  if (replay.ok !== true) return said('failed', `the script stopped (${String(replay.error_code ?? 'a check failed')})`);
  if (calls.some(r => r !== replay && Number(r.dispatched_atomic) > 0)) return said('failed', 'the attempt needed browser actions besides the script');
  return verdict.success ? said('transferred', null) : said('failed', `the end state is not the task's: ${verdict.reason.slice(0, 200)}`);
}

/**
 * The library after its candidates were tried on held-out values: every attempt of the L3 cells of `runDir` at an
 * instance of a script's family becomes evidence in its entry, whatever it says. A script nobody could try keeps
 * `connectivity-only`; one failure is enough for `transfer-failed`.
 */
export function validateTransfer(candidates: string, runDir: string, out: string): FrozenLibrary {
  const library = loadLibrary(candidates), ds = verified(runDir, 'validation run');
  if (library.file.candidates_sha256) throw new Error(`${candidates} was tried already; try its candidate file ${library.file.candidates_sha256.slice(0, 12)} again instead`);
  const used = (ds.run?.invariant.library as { sha256?: string } | null | undefined)?.sha256;
  if (used !== library.sha256) throw new Error(`the validation run used library ${used?.slice(0, 12) ?? 'none'}, not these candidates (${library.sha256.slice(0, 12)})`);
  const cells = (ds.plan?.cells ?? []).filter(c => armById(c.coords.arm).replay);
  const entries = library.file.entries.map((entry): ScriptEntry => {
    const mine = entry.family === null ? [] : cells.filter(c => instanceOf(c.coords.benchmark, c.coords.task_id)?.family === entry.family);
    const transfer = mine.map(c => checkTransfer(ds, runDir, entry, c));
    const validity = transfer.some(t => t.result === 'failed') ? 'transfer-failed' as const : transfer.some(t => t.result === 'transferred') ? 'held-out-transfer' as const : 'connectivity-only' as const;
    return { ...entry, validity, transfer };
  });
  return freezeLibrary(entries, out, { refused: library.file.refused, candidates_sha256: library.sha256 });
}
