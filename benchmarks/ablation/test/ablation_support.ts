import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FIXTURE_TASKS, seedStore } from '../adapters/fixtureForm.js';
import type { EnvironmentRecord } from '../adapters/types.js';
import { commitIndex, planRow, type AttemptIndex } from '../evidence.js';
import type { ArmSpec } from '../arms.js';
import { canonicalSha256, sha256 } from '../canonical.js';
import { freezeRun } from '../claims.js';
import { PROTOCOL_ID, PROTOCOL_SHA256 } from '../protocol.js';
import { JsonlAppender, ledgerPath, shardDir, ShardLedger } from '../ledger.js';
import { loadPlan, planFileDigests, writePlan } from '../plan.js';
import type { Evidence, PlanCell } from '../types.js';
import type { ToolBackend } from '../backend.js';
import { LibraryView } from '../library.js';
import { AtomicBudget, Deadline, type StepOutcome, type StepSink } from '../stepRunner.js';
import type { ExecContext } from '../toolExec.js';

/** Shared helpers of the ablation tests (not a test file itself). */

export const TEST_ORIGIN = 'http://127.0.0.1:9';

export interface SinkLog { dispatched: Array<{ step: number; kind: string }>; finished: StepOutcome[] }

export function memorySink(log: SinkLog = { dispatched: [], finished: [] }): StepSink & { log: SinkLog } {
  return { log, dispatching: (step, s) => { if (s.kind !== 'wait') log.dispatched.push({ step, kind: s.kind }); }, finished: o => { log.finished.push(o); } };
}

export function execContext(arm: ArmSpec, backend: ToolBackend, opts: { library?: LibraryView; deadlineMs?: number; maxAtomic?: number; origins?: string[] } = {}): ExecContext & { sink: ReturnType<typeof memorySink> } {
  return {
    arm, backend, library: opts.library ?? new LibraryView(undefined), nonce: 'n0', deadline: new Deadline(opts.deadlineMs ?? 60_000),
    budget: new AtomicBudget(opts.maxAtomic ?? 80), sink: memorySink(), allowedOrigins: opts.origins ?? [TEST_ORIGIN], replayed: new Set(), observed: {}
  };
}

export interface Recorder { calls: string[]; acts: Array<Record<string, unknown>> }
export const recorder = (): Recorder => ({ calls: [], acts: [] });

/** The page as the harness sees it in a fake backend; tests change it from act() to play downloads, tabs, new documents. */
export interface FakePage { document: string; pages: number; downloads: number; replaced: Set<string> }

/** A backend that behaves like Waymark for one page and records what reaches it. */
export function recordingBackend(rec: Recorder, opts: { actMs?: number; expectPassed?: boolean; fail?: (input: Record<string, unknown>) => Error | undefined; page?: FakePage; onAct?: (input: Record<string, unknown>, page: FakePage) => Record<string, unknown> | void } = {}): ToolBackend {
  const fake = opts.page ?? { document: 'doc-1', pages: 0, downloads: 0, replaced: new Set<string>() };
  return {
    pageState: async () => ({ document: fake.document, pages: fake.pages, downloads: fake.downloads }),
    pinTargets: async refs => {
      const pinnedIn = fake.document, pinned = new Set(refs.filter(ref => !fake.replaced.has(ref)));
      return { same: async ref => pinned.has(ref) && fake.document === pinnedIn && !fake.replaced.has(ref), release: async () => undefined };
    },
    pageId: 1,
    snapshot: async opts2 => { rec.calls.push(`snapshot ${JSON.stringify(opts2)}`); return { url: `${TEST_ORIGIN}/x`, text: 'x', refs: {} }; },
    fullAx: async () => { rec.calls.push('fullAx'); return { value: { tree: '- button "Go" [ref=e1]' }, reachability: { compact_refs: 1, shown_refs: 1, missing_refs: [], frames_included: 0, frames_not_included: 0, same_document: true, same_entity: true, changed_refs: [], semantic_changed_refs: [], document_version_changed: false, retaken: false, comparable: true } }; },
    read: async o => { rec.calls.push(`read ${JSON.stringify(o)}`); return { text: 'page', unchanged: false }; },
    navigate: async url => { rec.calls.push(`navigate ${url}`); return { url, title: 'Y' }; },
    act: async input => {
      rec.calls.push(`act ${String(input.kind)}`);
      rec.acts.push(JSON.parse(JSON.stringify(input)));
      if (opts.actMs) await new Promise(resolve => setTimeout(resolve, opts.actMs));
      const failure = opts.fail?.(input);
      if (failure) throw failure;
      const extra = opts.onAct?.(input, fake) ?? {};
      return { ok: true, after: { url: `${TEST_ORIGIN}/x`, title: 'X' }, changes: { added: ['[ref=e9] button "New"'] }, tokensSavedEst: 99, ...(input.expect ? { expect: { passed: opts.expectPassed ?? true } } : {}), ...extra };
    },
    wait: async spec => { rec.calls.push(`wait ${JSON.stringify(spec)}`); return { matched: true }; },
    currentUrl: async () => `${TEST_ORIGIN}/x`
  };
}

export const call = (name: string, args: object, id = 'c1') => ({ id, name, argumentsText: JSON.stringify(args) });

/** The JSON payload inside a tool result envelope. */
export function payload<T = Record<string, unknown>>(content: string): T {
  return JSON.parse(content.slice(content.indexOf('\n') + 1, content.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT'))) as T;
}

/** The ref of the element with this name in a compact snapshot result. */
export function refNamed(content: string, name: string): string | undefined {
  return Object.values(payload<{ refs?: Record<string, { ref: string; name: string }> }>(content).refs ?? {}).find(info => info.name === name)?.ref;
}

export type FixtureStore = ReturnType<typeof seedStore>;

/**
 * Fixture evidence (schema 2) for a mutation of the frozen initial state: witness hashes computed, one committed receipt
 * per new submission or contact write (what the fixture server would have receipted).
 */
export function fixtureEvidence(task_id: string, mutate: (store: FixtureStore) => void, opts: { init?: (store: FixtureStore) => void; attempt_id?: string; cell?: string; extra?: Partial<Evidence> } = {}): Evidence {
  const initial = seedStore(); opts.init?.(initial);
  const final = structuredClone(initial); mutate(final);
  const at = '2026-12-20T00:00:00.000Z';
  const attempt_id = opts.attempt_id ?? 'a1';
  const versionOf = (id: string) => final.contacts.find(c => c.id === id)?.version ?? 0;
  const receipts: Evidence['receipts'] = [
    ...final.submissions.slice(initial.submissions.length).map(sub => ({ path: '/api/onboarding', effect: { kind: 'submission' as const, id: sub.id, seq: sub.seq } })),
    ...final.contact_writes.slice(initial.contact_writes.length).map(w => ({ path: `/api/contacts/${w.contact_id}`, effect: { kind: 'contact_write' as const, contact_id: w.contact_id, seq: w.seq, version_before: versionOf(w.contact_id) - 1, version: versionOf(w.contact_id) } }))
  ].map((r, i) => ({ seq: i + 1, lease_id: 'L1', epoch: 1, attempt_id, op_id: `${attempt_id}:${i + 1}`, method: 'POST', status: 'committed' as const, accepted_at: at, committed_at: at, booked_at: at, ...r }));
  return {
    schema: 'wm-ablation-evidence/3', benchmark: 'fixture', release: 'fixture-1', task_id, seed_position: 0, attempt_id, cell: opts.cell ?? 'c1', lease_id: 'L1', epoch: 1,
    outcome: 'done', stop_reason: 'done:completed', done_status: 'completed', answer: null,
    witness: { initial_sha256: canonicalSha256(initial), task_version: 'test', seed: { position: 0, official_seed: null, order: 0 }, browser: null },
    initial_state: initial, final_state: final, final_sha256: canonicalSha256(final), receipts, pending_writes: 0, quarantined_requests: 0, cutoff_at: at, ...opts.extra
  };
}

export const CORRECT_FIELDS = { full_name: 'Ada Quist', email: 'ada.quist@example.test', department: 'Finance', start_date: '2027-01-11', confirm: true };
export const submit = (fields: object = {}) => (s: FixtureStore) => { s.submissions.push({ id: `R-${1001 + s.submissions.length}`, seq: s.submissions.length + 1, fields: { ...CORRECT_FIELDS, ...fields } }); };
/** A contact save as the fixture server records it: changed fields in the log, version + bump. */
export function save(id: string, changes: Record<string, string>, bump = 1) {
  return (s: FixtureStore) => {
    const c = s.contacts.find(x => x.id === id)! as unknown as Record<string, string | number>;
    const log: Record<string, { from: string; to: string }> = {};
    for (const [k, v] of Object.entries(changes)) { log[k] = { from: String(c[k]), to: v }; c[k] = v; }
    c.version = Number(c.version) + bump;
    s.contact_writes.push({ seq: s.contact_writes.length + 1, contact_id: id, changes: log });
  };
}

/** A run directory with a fixture plan, a run record (1 worker) and shard w0, for verifier-process tests. */
export function verifierRun(name: string): { runDir: string; dir: string; ledger: ShardLedger; run_id: string; cell: (task: string) => PlanCell } {
  const runDir = join(mkdtempSync(join(tmpdir(), `wm-abl-${name}-`)), 'run');
  writePlan(runDir, { study: 'verifier', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }, { id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: name });
  const run = freezeTestRun(runDir, 1);
  const dir = shardDir(runDir, 0);
  mkdirSync(dir, { recursive: true });
  const { cells } = loadPlan(runDir);
  return { runDir, dir, ledger: new ShardLedger(dir), run_id: run.run_id, cell: task => cells.find(c => c.coords.task_id === task)! };
}

/** A run record for a run directory that tests drive without runWorker (fixed sharding, no settings). */
export function freezeTestRun(runDir: string, workers: number) {
  return freezeRun(runDir, { protocol: { id: PROTOCOL_ID, sha256: PROTOCOL_SHA256 }, plan: planFileDigests(runDir), sharding: { workers }, invariant: {} });
}

const TASK_VERSIONS: Record<string, string> = Object.fromEntries(FIXTURE_TASKS.map(t => [t.id, canonicalSha256(t)]));

/**
 * Writes what the scheduler and the environment write for one attempt (review r6 §2.4 two-phase evidence): start row,
 * a request and its reply, one act call per committed receipt (dispatch + result rows, the op id each receipt names),
 * a done call, the environment record and its journal rows, the executor's declaration, the end row, and the immutable
 * attempt record. Returns the attempt id and the record digest the verifier must be told.
 */
export function recordedAttempt(run: { dir: string; ledger: ShardLedger; run_id: string }, cell: PlanCell, evidence: Evidence | null, opts: { ended?: boolean; executor?: string; mutateRecord?: (r: EnvironmentRecord) => void; mutateIndex?: (i: AttemptIndex) => void } = {}): { attempt_id: string; index_sha256: string; envPath: string; declarationPath: string } {
  const attempt_id = randomUUID(), ledger = run.ledger, at = (n: number) => new Date(Date.UTC(2026, 11, 20, 0, 0, n)).toISOString();
  const owner = { run_id: run.run_id, cell: cell.key, attempt_id, worker: 0, session_id: 's', epoch: 1 };
  const offsets = ledger.offsets();
  const started = { type: 'attempt_started' as const, attempt_id, cell: cell.key, worker: 0, n: 1, at: at(0), executor: opts.executor ?? 'sim', session_id: 's', run_id: run.run_id, epoch: 1 };
  ledger.write('attempts', started, true);
  const base = { attempt_id, cell: cell.key };
  ledger.write('requests', { phase: 'sent', request_id: `${attempt_id}-r1`, parent_request_id: null, ...base, turn: 1, retry: 0, provider: 'scripted', synthetic: true, model_requested: 'scripted', sent_at: at(1), request_bytes: 1, request_sha256: 'x' });
  ledger.write('requests', { phase: 'completed', request_id: `${attempt_id}-r1`, ...base, received_at: at(1), duration_ms: 1, outcome: 'ok', http_status: 200, error: null, retryable: null, late: false, response_bytes: 1, response_sha256: 'y', response_id: null, model_reported: 'scripted', system_fingerprint: null, service_tier: null, provider_created_at: null, finish: 'tool_calls', finish_detail: null, tool_calls: 1, dropped_tool_calls: 0, usage: null, usage_bad: [], usage_missing: true, usage_notes: [], tokens: null, reasoning_tokens: null, cost_status: 'usage_missing', cost_nano: null, currency: null, rate_key: null, price_table: 'x', priced_at: null, priced_at_source: null, price_note: null });
  const committed = evidence?.receipts.filter(r => r.status === 'committed') ?? [];
  committed.forEach((_r, i) => {
    const action_id = `${attempt_id}-a${i + 1}`;
    ledger.write('actions', { type: 'atomic', ...base, action_id, phase: 'dispatch', seq: i + 1, step: 0, kind: 'click', target: 'role', at: at(2) });
    ledger.write('actions', { type: 'atomic', ...base, action_id, phase: 'result', step: 0, kind: 'click', action: 'ok', assertion: 'none', continued: true, code: null, duration_ms: 1 });
    ledger.write('actions', { type: 'call', ...base, action_id, turn: 1, request_id: `${attempt_id}-r1`, tool_call_id: 'c', index_in_reply: 0, tool: 'act', args: { kind: 'click' }, refused: false, planned_atomic: 1, dispatched_atomic: 1, ok: true, error_code: null, started_at: at(2), duration_ms: 1 });
  });
  const done = evidence?.outcome === 'done';
  if (done) ledger.write('actions', { type: 'call', ...base, action_id: `${attempt_id}-done`, turn: 1, request_id: `${attempt_id}-r1`, tool_call_id: 'd', index_in_reply: 0, tool: 'done', args: { status: evidence!.done_status, answer_length: evidence!.answer?.length ?? null, answer_sha256: evidence!.answer === null ? null : sha256(evidence!.answer) }, refused: false, planned_atomic: 0, dispatched_atomic: 0, ok: true, error_code: null, started_at: at(3), duration_ms: 0 });
  let envRef: { path: string; bytes: number; sha256: string } | null = null;
  const envPath = join(run.dir, 'env', `${attempt_id}.json`);
  if (evidence) {
    const journalPath = join(run.dir, 'env', 'journal.jsonl');
    const journal = new JsonlAppender(journalPath), from = statSync(journalPath).size;
    const receipts = evidence.receipts.map((r, i) => ({ ...r, attempt_id, lease_id: 'L1', epoch: 1, op_id: r.status === 'committed' ? `${attempt_id}:${committed.indexOf(r) + 1}` : r.op_id, accepted_at: at(2), committed_at: r.status === 'committed' ? at(2) : null, booked_at: at(2), seq: i + 1 }));
    journal.append({ type: 'lease', lease_id: 'L1', owner, task_id: evidence.task_id, seed_position: 0, at: at(1) });
    for (const r of receipts) journal.append({ type: 'receipt', ...r });
    journal.append({ type: 'cutoff', lease_id: 'L1', at: at(4), reason: 'test' });
    journal.append({ type: 'sealed', lease_id: 'L1', at: at(5), pending: evidence.pending_writes });
    journal.close();
    const bytes = readFileSync(journalPath).subarray(from);
    const record: EnvironmentRecord = {
      schema: 'wm-ablation-env-record/1', benchmark: 'fixture', release: evidence.release, owner, lease_id: 'L1', task_id: evidence.task_id, seed_position: evidence.seed_position,
      witness: { task_id: evidence.task_id, seed: evidence.witness.seed, task_version: evidence.witness.task_version === 'test' ? TASK_VERSIONS[evidence.task_id] ?? 'none' : evidence.witness.task_version, initial_sha256: evidence.witness.initial_sha256 },
      entry: { origin: 'http://127.0.0.1:1', token_sha256: 'x' },
      timeline: { leased_at: at(1), restored_at: at(1), prepared_at: at(1), deadline_at: null, cutoff_at: at(4), cutoff_reason: 'test', settled_at: at(4), sealed_at: at(5) },
      initial_state: evidence.initial_state, final_state: evidence.final_state, final_sha256: evidence.final_sha256, receipts, pending: evidence.pending_writes, quarantined: [],
      journal: { path: 'env/journal.jsonl', from, to: from + bytes.length, rows: bytes.toString('utf8').split('\n').filter(Boolean).length, sha256: sha256(bytes) }
    };
    opts.mutateRecord?.(record);
    const text = JSON.stringify(record, null, 2) + '\n';
    writeFileSync(envPath, text);
    envRef = { path: `env/${attempt_id}.json`, bytes: Buffer.byteLength(text), sha256: sha256(text) };
  }
  const declaration = ledger.writeEvidence(attempt_id, { schema: 'wm-ablation-declaration/1', attempt_id, cell: cell.key, answer: evidence?.answer ?? null, browser_witness: evidence?.witness.browser ?? null });
  const counts = { requests: 1, turns: 1, tool_calls: committed.length + (done ? 1 : 0), refused_calls: 0, micro_actions: committed.length };
  const ended = { type: 'attempt_ended' as const, attempt_id, cell: cell.key, at: at(6), outcome: evidence?.outcome ?? 'harness_error', stop_reason: evidence?.stop_reason ?? 'runner threw', done_status: evidence?.done_status ?? null, evidence: declaration, env_record: envRef, counts, timings: { wall_ms: 0, model_wait_ms: 0, backoff_ms: 0, tool_ms: 0 }, setup_ms: 0, error: null };
  if (opts.ended === false) return { attempt_id, index_sha256: '0'.repeat(64), envPath, declarationPath: join(run.dir, declaration.file) };
  ledger.write('attempts', ended, true);
  const rangeAt = (file: 'requests' | 'actions' | 'observations' | 'resources') => { const path = ledgerPath(run.dir, file); const all = existsSync(path) ? readFileSync(path) : Buffer.alloc(0); const slice = all.subarray(offsets[file]); return { file: `${file}.jsonl`, from: offsets[file], to: offsets[file] + slice.length, rows: slice.toString('utf8').split('\n').filter(Boolean).length, sha256: sha256(slice) }; };
  const index: AttemptIndex = { schema: 'wm-ablation-attempt-index/1', owner, plan_row: planRow(cell), executor: started.executor, started, ended, quarantined: null, declaration: { path: declaration.file, bytes: declaration.bytes, sha256: declaration.sha256 }, env_record: envRef, execution: { requests: rangeAt('requests'), actions: rangeAt('actions'), observations: rangeAt('observations'), resources: rangeAt('resources') } };
  opts.mutateIndex?.(index);
  const committedIndex = commitIndex(run.dir, index);
  ledger.write('attempts', { type: 'attempt_indexed', attempt_id, cell: cell.key, at: at(7), index: committedIndex.path, index_sha256: committedIndex.sha256 }, true);
  return { attempt_id, index_sha256: committedIndex.sha256, envPath, declarationPath: join(run.dir, declaration.file) };
}
