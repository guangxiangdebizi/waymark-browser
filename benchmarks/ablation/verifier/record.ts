import type { EnvironmentRecord } from '../adapters/types.js';
import { canonicalJson, canonicalSha256, sha256 } from '../canonical.js';
import { ATTEMPT_ID, filesNamedBy, indexRelPath, planRow, recheckIndex, recheckNamed, rowsInRanges, type AttemptIndex, type Declaration, type ExecutionFile } from '../evidence.js';
import type { Evidence, PlanCell, VerdictCheck } from '../types.js';

/**
 * The verifier's reading of one immutable attempt record (review r6 §2.4, §5): the record is found by attempt id
 * inside the shard (the caller never names a file), must hash to the digest it was told, and every reference and
 * range in it is re-hashed. Then the cross-checks the review lists, each its own check id: owner and plan row;
 * termination against the rows (a done call exactly when the attempt says done, with the same status and answer
 * digest); counts against the rows; one terminal row per dispatched action; the time window (start, lease, cutoff,
 * receipts, seal, end); the environment record's owner, task version and receipts (object, versions, operation, lease,
 * epoch, attempt, and the harness operation that issued each committed write); the environment journal; the browser
 * witness. Any failure makes the attempt not judgeable with integrity set, which blocks a formal summary.
 */

type Row = Record<string, unknown>;
/**
 * inputs_sha256 (review r7 §2.2 same-id-changed-journal): one digest over every byte the judgement reads (the record,
 * the declaration, the environment record, its journal range, the execution ranges); a verdict answers again only for
 * the same digest. changed: every input that no longer hashes as the record (or the environment record) says.
 */
export interface RecordInputs { index: AttemptIndex; declaration: Declaration | null; env: EnvironmentRecord | null; rows: Record<ExecutionFile, Row[]>; journal: Row[] | null; changed: string[]; inputs_sha256: string }

const parse = <T>(bytes: Buffer | undefined): T | null => { if (!bytes) return null; try { return JSON.parse(bytes.toString('utf8')) as T; } catch { return null; } };

/** Reads and re-hashes one attempt record; throws when it may not be judged at all (unknown id, digest mismatch). */
export function loadRecord(read: (rel: string) => Buffer | undefined, attemptId: string, indexSha: string): RecordInputs {
  if (!ATTEMPT_ID.test(attemptId)) throw new Error('an attempt id is a UUID');
  const bytes = read(indexRelPath(attemptId));
  if (!bytes) throw new Error(`no attempt record for ${attemptId} in this shard`);
  if (sha256(bytes) !== indexSha) throw new Error(`the attempt record of ${attemptId} does not hash to the digest given; it is not judged`);
  const index = parse<AttemptIndex>(bytes);
  if (!index || index.schema !== 'wm-ablation-attempt-index/1') throw new Error(`the attempt record of ${attemptId} has an unknown shape`);
  const declBytes = index.declaration ? read(index.declaration.path) : undefined, envBytes = index.env_record ? read(index.env_record.path) : undefined;
  const env = parse<EnvironmentRecord>(envBytes);
  const changed = recheckIndex(index, read);
  let journal: Row[] | null = null, slice: Buffer | undefined;
  if (env?.journal?.path) {
    slice = read(env.journal.path)?.subarray(env.journal.from, env.journal.to);
    if (slice && sha256(slice) === env.journal.sha256) journal = slice.toString('utf8').split('\n').filter(Boolean).map(line => parse<Row>(Buffer.from(line)) ?? { torn: true });
    else changed.push(`environment journal ${env.journal.path} bytes ${env.journal.from}-${env.journal.to} changed after the environment record`);
  }
  // Files the environment record itself names for its judge (a recorded official evaluation): inputs like the rest.
  const attached = filesNamedBy(env).map(ref => read(ref.path));
  changed.push(...recheckNamed(env, read));
  const digests = [indexSha, ...attached.map(b => (b ? sha256(b) : '-')), ...[declBytes, envBytes, slice].map(b => (b ? sha256(b) : '-')), ...Object.values(index.execution).map(range => { const all = read(range.file); return all ? sha256(all.subarray(range.from, range.to)) : '-'; })];
  return { index, declaration: parse<Declaration>(declBytes), env, rows: rowsInRanges(index, read), journal, changed, inputs_sha256: sha256(digests.join('\n')) };
}

const within = (t: unknown, from: unknown, to: unknown) => typeof t === 'string' && typeof from === 'string' && typeof to === 'string' && from <= t && t <= to;

/** receiptObjects: the benchmark's own rule for what a committed receipt must name. */
export interface RecordContext { runId: string; worker: number; workers: number; cell: PlanCell | undefined; taskVersion: string | undefined; receiptObjects: (env: EnvironmentRecord) => boolean }

export function integrityChecks(x: RecordInputs, ctx: RecordContext): VerdictCheck[] {
  const { index, env, declaration } = x, started = index.started, ended = index.ended, id = started.attempt_id;
  const calls = x.rows.actions.filter(r => r.type === 'call'), atomic = x.rows.actions.filter(r => r.type === 'atomic');
  const dispatches = atomic.filter(r => r.phase === 'dispatch'), results = atomic.filter(r => r.phase === 'result');
  const checks: VerdictCheck[] = [];
  const check = (checkId: string, passed: boolean) => checks.push({ id: checkId, passed });
  const owner = index.owner;
  check('record.owner', owner.attempt_id === id && owner.cell === started.cell && owner.session_id === started.session_id && owner.epoch === started.epoch && owner.run_id === started.run_id && owner.run_id === ctx.runId && owner.worker === ctx.worker && started.worker === ctx.worker);
  check('record.plan_row', Boolean(ctx.cell) && canonicalJson(index.plan_row) === canonicalJson(planRow(ctx.cell!)) && ctx.cell!.order % ctx.workers === ctx.worker && (!ended || ended.attempt_id === id && ended.cell === started.cell));
  check('record.inputs_unchanged', x.changed.length === 0);
  check('rows.this_attempt', Object.values(x.rows).every(rows => rows.every(r => !r.torn && r.attempt_id === id && r.cell === started.cell)));
  if (!ended) return checks;
  const done = calls.filter(c => c.tool === 'done' && !c.refused);
  const answerSha = declaration?.answer === null || declaration?.answer === undefined ? null : sha256(declaration.answer);
  const doneArgs = (done[0]?.args ?? {}) as { status?: string; answer_sha256?: string | null };
  check('termination.matches_rows', ended.outcome === 'done'
    ? done.length === 1 && calls.at(-1) === done[0] && doneArgs.status === ended.done_status && (doneArgs.answer_sha256 ?? null) === answerSha && ended.stop_reason === `done:${ended.done_status}`
    : done.length === 0 && ended.done_status === null && answerSha === null);
  const sent = x.rows.requests.filter(r => r.phase === 'sent');
  check('counts.match_rows', !ended.counts || (ended.counts.requests === sent.length && ended.counts.tool_calls === calls.length && ended.counts.refused_calls === calls.filter(c => c.refused).length && ended.counts.micro_actions === dispatches.length));
  const resultKey = (r: Row) => `${r.action_id}\0${r.step}`;
  const resultCounts = new Map<string, number>();
  for (const r of results) resultCounts.set(resultKey(r), (resultCounts.get(resultKey(r)) ?? 0) + 1);
  check('dispatch.one_terminal_state', dispatches.every(d => resultCounts.get(resultKey(d)) === 1) && results.length === dispatches.length && calls.every(c => c.dispatched_atomic === dispatches.filter(d => d.action_id === c.action_id).length));
  check('declaration.this_attempt', Boolean(declaration) && declaration!.attempt_id === id && declaration!.cell === started.cell);
  check('time.requests_in_window', sent.every(r => within(r.sent_at, started.at, ended.at)));
  if (ended.outcome === 'harness_error' && !env) return checks;
  const t = env?.timeline;
  // The page address the official evaluation starts from is the one the executor declared, not one put in later.
  if (env?.site) check('declaration.final_url', (declaration?.final_url ?? null) === env.site.final_url);
  check('env.present', Boolean(env));
  if (!env || !t) return checks;
  check('env.owner', canonicalJson(env.owner) === canonicalJson(owner) && env.task_id === ctx.cell?.coords.task_id && env.seed_position === ctx.cell?.coords.seed_position && env.benchmark === ctx.cell?.coords.benchmark && env.release === ctx.cell?.coords.release);
  check('env.task_version', ctx.taskVersion !== undefined && env.witness.task_version === ctx.taskVersion);
  check('time.window', within(t.leased_at, started.at, ended.at) && within(t.cutoff_at, t.leased_at, t.sealed_at) && within(t.sealed_at, t.leased_at, ended.at));
  // The operation key each dispatch carried (review r7 §2.5: a replay-bound key, or attempt:seq).
  const ops = new Set(dispatches.map(d => typeof d.op === 'string' ? d.op : `${id}:${d.seq}`));
  const committed = env.receipts.filter(r => r.status === 'committed');
  check('receipts.this_lease', env.receipts.every((r, i) => r.seq === i + 1 && r.lease_id === env.lease_id && r.attempt_id === id && r.epoch === owner.epoch));
  check('receipts.times', committed.every(r => within(r.accepted_at, t.leased_at, t.cutoff_at) && within(r.committed_at, r.accepted_at, r.booked_at) && within(r.booked_at, r.accepted_at, t.sealed_at)));
  check('receipts.object', ctx.receiptObjects(env));
  check('receipts.issued_by_a_dispatch', committed.every(r => r.op_id !== null && ops.has(r.op_id)));
  const journalReceipts = (x.journal ?? []).filter(r => r.type === 'receipt' && r.lease_id === env.lease_id);
  check('env.journal', x.journal !== null && canonicalJson(journalReceipts.map(({ type: _t, ...r }) => r)) === canonicalJson(env.receipts) && x.journal.some(r => r.type === 'lease' && r.lease_id === env.lease_id) && x.journal.some(r => r.type === 'sealed' && r.lease_id === env.lease_id));
  const browser = declaration?.browser_witness ?? null;
  check('browser.clean', index.executor === 'browser'
    ? Boolean(browser) && ['cookies', 'local_storage', 'session_storage'].every(k => browser![k] === 0) && ['indexed_db', 'cache_storage'].every(k => browser![k] === 0 || browser![k] === null)
    : browser === null);
  return checks;
}

/** The evidence the business rules judge: the environment's record joined with the executor's declaration and end row. */
export function evidenceOf(x: RecordInputs): Evidence | null {
  const { env, index, declaration } = x;
  if (!env || !index.ended) return null;
  return {
    schema: 'wm-ablation-evidence/3', benchmark: env.benchmark, release: env.release, task_id: env.task_id, seed_position: env.seed_position, attempt_id: index.owner.attempt_id, cell: index.owner.cell,
    lease_id: env.lease_id, epoch: env.owner.epoch, outcome: index.ended.outcome, stop_reason: index.ended.stop_reason, done_status: index.ended.done_status, answer: declaration?.answer ?? null,
    witness: { initial_sha256: env.witness.initial_sha256, task_version: env.witness.task_version, seed: env.witness.seed, browser: declaration?.browser_witness ?? null },
    initial_state: env.initial_state, final_state: env.final_state, final_sha256: env.final_sha256, receipts: env.receipts, pending_writes: env.pending, quarantined_requests: env.quarantined.length,
    cutoff_at: env.timeline.cutoff_at, env_record: index.env_record ?? undefined, ...(env.site ? { site: env.site } : {})
  };
}

export const digestOf = canonicalSha256;
