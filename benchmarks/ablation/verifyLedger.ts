import type { EnvironmentRecord } from './adapters/types.js';
import type { AttemptEnded, AttemptIndexed, AttemptQuarantined, AttemptRow, AttemptStarted, CellSealed } from './attempts.js';
import { canonicalJson, sha256 } from './canonical.js';
import type { Claim, HandoverRecord, RunRecord, ShardHolder } from './claims.js';
import { effectsFromFiles, sendProofs } from './authority.js';
import { allocatedTotals, billingFacts, type BillingFacts, type SendProofs } from './costs.js';
import { readSnapshot, rootOf, snapshotFiles, type Snapshot, type SnapshotFile } from './dataset.js';
import { EXECUTION_FILES, planRow, recheckIndex, recheckNamed, type AttemptIndex, type ExecutionFile } from './evidence.js';
import type { SealEntry } from './ledger.js';
import { manifestDrift } from './manifest.js';
import type { CompletedRow, RequestRow, SentRow } from './meter.js';
import { cellsForWorker, expandPlan, type PlanFile } from './plan.js';
import { validatePriceTable, type PriceTable } from './prices.js';
import { PROTOCOL_SHA256 } from './protocol.js';
import { recount } from './recount.js';
import { EFFECTS_DIR, SHARD_LOGS } from './sealedSet.js';
import { journalProblems } from './envJournal.js';
import type { DependencyRow } from './scheduler.js';
import type { PlanCell, VerdictRow } from './types.js';

/**
 * verify-ledger over one snapshot (review r6 §2.4). It reads nothing itself: it checks the bytes of a snapshot
 * (dataset.ts) and returns a VerifiedDataset that the summary consumes as it is. Two modes:
 * - recoverable: what a resume needs: seals still hold, ids unique run-wide, every row points to rows that exist and
 *   agree (run record -> plan -> shard -> session and epoch -> cell -> attempt -> attempt record -> request -> call ->
 *   atomic action; verdicts and seals to attempt records), every attempt record re-hashes, every cost is recomputed and
 *   independently recounted. Torn rows, open attempts and rows not yet in an attempt record are warnings.
 * - publishable: additionally every shard of the fixed sharding is present and closed, the last seal covers every file
 *   whole, every attempt has a record, the records' ranges tile every execution file exactly, every plan cell is sealed
 *   exactly once, the controls are sealed and point to attempts. Only a publishable dataset may give unit costs.
 */

export type LedgerMode = 'recoverable' | 'publishable';
export interface LedgerReport { ok: boolean; mode: LedgerMode; problems: string[]; warnings: string[]; counts: Record<string, Record<string, number>> }

type Row = Record<string, unknown>;
export interface ShardData {
  name: string;
  worker: number;
  attempts: AttemptRow[];
  /** Execution rows inside a committed attempt record's range (rows outside are a problem and never counted). */
  requests: RequestRow[];
  actions: Row[];
  observations: Row[];
  resources: Row[];
  verdicts: VerdictRow[];
  manifests: Row[];
  /** Planned tasks this shard could not run where it ran (dependencies.jsonl), by task id. */
  dependencies: Map<string, DependencyRow>;
  records: Map<string, { index: AttemptIndex; sha256: string; env: EnvironmentRecord | null }>;
}

export interface VerifiedDataset extends LedgerReport {
  schema: 'wm-ablation-dataset/1';
  root_sha256: string;
  files: SnapshotFile[];
  run: RunRecord | null;
  plan: { file: PlanFile; cells: PlanCell[] } | null;
  table: PriceTable | null;
  shards: ShardData[];
  billing: BillingFacts;
  controls: Row[];
}

const parseRows = <T>(bytes: Buffer | undefined) => {
  const rows: T[] = [], torn: number[] = [];
  (bytes?.toString('utf8') ?? '').split('\n').forEach((line, i) => { if (!line) return; try { rows.push(JSON.parse(line) as T); } catch { torn.push(i + 1); } });
  return { rows, torn };
};
const parseJson = <T>(bytes: Buffer | undefined): T | null => { if (!bytes) return null; try { return JSON.parse(bytes.toString('utf8')) as T; } catch { return null; } };

function unique<T>(rows: T[], key: (row: T) => string, what: string, problems: string[]): Map<string, T> {
  const seen = new Map<string, T>();
  for (const row of rows) { const k = key(row); if (seen.has(k)) problems.push(`duplicate ${what} ${k}`); else seen.set(k, row); }
  return seen;
}

/**
 * Costs (review r6 §2.2): every stored cost equals the summariser's recomputation (costs.ts), and the independent
 * recount (recount.ts, no shared formula) agrees with it on every transmission, every billing event and every cell.
 */
export function checkCosts(requestShards: Array<{ shard: string; rows: RequestRow[]; proofs?: SendProofs }>, table: PriceTable, problems: string[]): BillingFacts {
  const facts = billingFacts(requestShards, table), second = recount(requestShards, table);
  for (const fact of facts.transmissions) {
    if (fact.mismatch) problems.push(`${fact.shard} request ${fact.request_id}: ${fact.mismatch}`);
    const other = second.transmissions.get(fact.request_id);
    if (!other || other.status !== fact.state || other.cost !== fact.cost || other.currency !== fact.currency || other.rate_key !== fact.rate_key) problems.push(`${fact.shard} request ${fact.request_id}: the independent recount gives ${other ? `${other.status} ${other.cost ?? '-'} ${other.currency ?? ''}` : 'nothing'}, the summary ${fact.state} ${fact.cost ?? '-'} ${fact.currency ?? ''}`);
  }
  for (const event of facts.events) {
    const other = second.events.get(event.event);
    if (!other || other.state !== event.state || other.cost !== event.cost || other.currency !== event.currency || other.cell !== (event.allocated?.cell ?? null)) problems.push(`billing event ${event.event.replace(/\0/g, '/')}: the independent recount disagrees (${other?.state ?? 'missing'} vs ${event.state})`);
  }
  const mine = allocatedTotals(facts.events);
  for (const cell of new Set([...mine.keys(), ...second.cells.keys()])) {
    const a = mine.get(cell) ?? new Map(), b = second.cells.get(cell) ?? new Map();
    for (const currency of new Set([...a.keys(), ...b.keys()])) if (a.get(currency) !== b.get(currency)) problems.push(`cell ${cell}: allocated ${currency} ${a.get(currency) ?? 0n} by the summary, ${b.get(currency) ?? 0n} by the independent recount`);
  }
  return facts;
}

/** Seals of a shard against the snapshot bytes: every sealed prefix still hashes the same; publishable: the last covers all. */
function checkSeals(snap: Snapshot, name: string, mode: LedgerMode, problems: string[]): void {
  const { rows: seals, torn } = parseRows<SealEntry>(snap.files.get(`shards/${name}/seals.jsonl`));
  torn.forEach(line => problems.push(`${name} seals.jsonl line ${line} is not JSON`));
  const sealedEffects = new Set<string>();
  for (const seal of seals) {
    for (const [file, sealed] of Object.entries(seal.files)) {
      const bytes = snap.files.get(`shards/${name}/${file}.jsonl`) ?? Buffer.alloc(0);
      if (bytes.length < sealed.bytes || sha256(bytes.subarray(0, sealed.bytes)) !== sealed.sha256) problems.push(`${name} seal ${seal.seq}: ${file}.jsonl sealed prefix changed`);
    }
    for (const [effect, digest] of seal.effects ?? []) {
      sealedEffects.add(effect);
      const bytes = snap.files.get(`shards/${name}/${EFFECTS_DIR}/${effect}`);
      if (!bytes || sha256(bytes) !== digest) problems.push(`${name} seal ${seal.seq}: effect record ${effect} is missing or changed`);
    }
  }
  if (mode !== 'publishable') return;
  if (!seals.length) { problems.push(`${name}: never sealed`); return; }
  seals.forEach((seal, i) => { if (seal.seq !== i + 1) problems.push(`${name}: seal sequence broken at ${i + 1}`); });
  const last = seals.at(-1)!;
  for (const file of SHARD_LOGS) {
    const bytes = snap.files.get(`shards/${name}/${file}.jsonl`) ?? Buffer.alloc(0), sealed = last.files[file];
    if (!sealed) { if (bytes.length) problems.push(`${name}: the last seal does not cover ${file}.jsonl`); }
    else if (sealed.bytes !== bytes.length) problems.push(`${name}: ${file}.jsonl has ${bytes.length - sealed.bytes} bytes after the last seal`);
  }
  // Review r7 §2.2: an effect record (a fate) that appeared after the last seal is outside the sealed set.
  const prefix = `shards/${name}/${EFFECTS_DIR}/`;
  for (const rel of snap.files.keys()) if (rel.startsWith(prefix) && !sealedEffects.has(rel.slice(prefix.length))) problems.push(`${name}: effect record ${rel.slice(prefix.length)} was not sealed`);
}

interface ShardContext { snap: Snapshot; run: RunRecord | null; cells: Map<string, PlanCell>; owned: Set<string>; mode: LedgerMode; problems: string[]; warnings: string[]; global: { attempts: Map<string, string>; requests: Map<string, string>; calls: Map<string, string>; verdicts: Map<string, string> } }

function checkShard(name: string, worker: number, x: ShardContext): ShardData {
  const p = (text: string) => x.problems.push(`${name} ${text}`), soft = (text: string) => (x.mode === 'publishable' ? x.problems : x.warnings).push(`${name} ${text}`);
  const file = (f: string) => x.snap.files.get(`shards/${name}/${f}`);
  const read = <T>(f: string) => { const r = parseRows<T>(file(f)); r.torn.forEach(line => soft(`${f} line ${line}: not JSON (a row torn by a crash)`)); return r.rows; };
  const attempts = read<AttemptRow>('attempts.jsonl'), verdicts = read<VerdictRow>('verdicts.jsonl'), manifests = read<Row>('manifests.jsonl');
  checkSeals(x.snap, name, x.mode, x.problems);

  // Sessions: a manifest row per session, its epoch held by that session in the lock records, its run and invariant.
  const sessions = new Map<string, Row>();
  for (const m of manifests) {
    const holder = parseJson<ShardHolder>(x.snap.files.get(`locks/w${worker}/epoch-${String(m.epoch).padStart(6, '0')}.json`));
    if (!holder || holder.session_id !== m.session_id || holder.worker !== worker) p(`session ${String(m.session_id)} has no lock record for epoch ${String(m.epoch)}`);
    if (x.run && m.run_id !== x.run.run_id) p(`session ${String(m.session_id)} names run ${String(m.run_id)}`);
    if (x.run) { const drift = manifestDrift(x.run.invariant, m); if (drift.length) p(`session ${String(m.session_id)} differs from the run record in ${drift.join(', ')}`); }
    if (m.worker !== worker) p(`session ${String(m.session_id)} says worker ${String(m.worker)}`);
    sessions.set(String(m.session_id), m);
  }

  const of = <K extends AttemptRow['type']>(type: K) => attempts.filter((row): row is Extract<AttemptRow, { type: K }> => row.type === type);
  const started = unique(of('attempt_started'), r => r.attempt_id, `${name} attempt_started`, x.problems) as Map<string, AttemptStarted>;
  const ended = unique(of('attempt_ended'), r => r.attempt_id, `${name} attempt_ended`, x.problems) as Map<string, AttemptEnded>;
  const quarantined = unique(of('attempt_quarantined'), r => r.attempt_id, `${name} attempt_quarantined`, x.problems) as Map<string, AttemptQuarantined>;
  const indexed = unique(of('attempt_indexed'), r => r.attempt_id, `${name} attempt_indexed`, x.problems) as Map<string, AttemptIndexed>;
  const cellSeals = unique(of('cell_sealed'), r => r.cell, `${name} cell_sealed`, x.problems) as Map<string, CellSealed>;
  const cellOf = (id: string) => started.get(id)?.cell;
  for (const row of started.values()) {
    if (x.global.attempts.has(row.attempt_id)) p(`attempt ${row.attempt_id} also started in ${x.global.attempts.get(row.attempt_id)}`);
    x.global.attempts.set(row.attempt_id, name);
    if (!x.owned.has(row.cell)) p(`attempt ${row.attempt_id} is for ${row.cell}, which is not a cell this shard owns`);
    if (row.worker !== worker) p(`attempt ${row.attempt_id} says worker ${row.worker}`);
    const session = sessions.get(row.session_id);
    if (!session || session.epoch !== row.epoch) p(`attempt ${row.attempt_id} names session ${row.session_id} epoch ${row.epoch}, which has no manifest and lock record in this shard`);
    if (x.run && row.run_id !== x.run.run_id) p(`attempt ${row.attempt_id} names run ${row.run_id}`);
  }
  for (const [id, row] of [...ended, ...quarantined, ...indexed]) { if (!started.has(id)) p(`attempt ${id} has a ${row.type} row without a start row`); else if (row.cell !== cellOf(id)) p(`attempt ${id}: ${row.type} for another cell`); }
  for (const id of ended.keys()) if (quarantined.has(id)) p(`attempt ${id} both ended and quarantined`);
  const open = [...started.keys()].filter(id => !ended.has(id) && !quarantined.has(id));
  if (open.length) soft(`${open.length} attempt(s) open (started, neither ended nor quarantined)`);
  const unrecorded = [...started.keys()].filter(id => !indexed.has(id) && !open.includes(id));
  if (unrecorded.length) soft(`${unrecorded.length} attempt(s) ended or quarantined without an attempt record`);

  // Attempt records: digest, content equal to the rows, owner, plan row, references re-hashed.
  const records = new Map<string, { index: AttemptIndex; sha256: string; env: EnvironmentRecord | null }>();
  for (const row of indexed.values()) {
    const bytes = file(row.index);
    if (!bytes || row.index !== `attempt_index/${row.attempt_id}.json`) { p(`attempt ${row.attempt_id}: record ${row.index} is missing`); continue; }
    if (sha256(bytes) !== row.index_sha256) { p(`attempt ${row.attempt_id}: the record no longer hashes to ${row.index_sha256.slice(0, 12)}`); continue; }
    const index = parseJson<AttemptIndex>(bytes)!;
    const s = started.get(row.attempt_id);
    if (!s || canonicalJson(index.started) !== canonicalJson(s) || canonicalJson(index.ended) !== canonicalJson(ended.get(row.attempt_id) ?? null) || canonicalJson(index.quarantined) !== canonicalJson(quarantined.get(row.attempt_id) ?? null)) p(`attempt ${row.attempt_id}: the record's start/end rows differ from attempts.jsonl`);
    const cell = x.cells.get(index.started.cell);
    if (!cell || canonicalJson(index.plan_row) !== canonicalJson(planRow(cell))) p(`attempt ${row.attempt_id}: the record's plan row is not the plan's`);
    if (index.owner.attempt_id !== row.attempt_id || index.owner.worker !== worker || (x.run && index.owner.run_id !== x.run.run_id)) p(`attempt ${row.attempt_id}: the record's owner is wrong`);
    for (const problem of recheckIndex(index, file)) p(`attempt ${row.attempt_id}: ${problem}`);
    const env = parseJson<EnvironmentRecord>(index.env_record ? file(index.env_record.path) : undefined);
    if (env?.journal?.path) { const j = file(env.journal.path); if (!j || sha256(j.subarray(env.journal.from, env.journal.to)) !== env.journal.sha256) p(`attempt ${row.attempt_id}: environment journal range changed`); }
    for (const problem of recheckNamed(env, file)) p(`attempt ${row.attempt_id}: ${problem}`);
    records.set(row.attempt_id, { index, sha256: row.index_sha256, env });
  }

  // Review r7 §2.2: the environment journal is checked whole, not only the range each environment record names.
  const journal = journalProblems(file('env/journal.jsonl'), [...records.values()].flatMap(r => (r.env ? [r.env] : [])), new Set(started.keys()), x.mode === 'publishable');
  journal.problems.forEach(p);
  journal.warnings.forEach(w => x.warnings.push(`${name} ${w}`));

  // Ranges tile every execution file; rows inside a range name its attempt; rows outside any range are never counted.
  const inRange = {} as Record<ExecutionFile, Row[]>;
  for (const f of EXECUTION_FILES) {
    const bytes = file(`${f}.jsonl`) ?? Buffer.alloc(0);
    const ranges = [...records.values()].map(r => ({ id: r.index.owner.attempt_id, ...r.index.execution[f] })).sort((a, b) => a.from - b.from || a.to - b.to);
    let at = 0;
    inRange[f] = [];
    for (const range of ranges) {
      if (range.from !== at) p(`${f}.jsonl bytes ${at}-${range.from} belong to no attempt record`);
      at = Math.max(at, range.to);
      for (const line of bytes.subarray(range.from, range.to).toString('utf8').split('\n').filter(Boolean)) {
        const row = parseJson<Row>(Buffer.from(line));
        if (!row) continue;
        if (row.attempt_id !== range.id) p(`${f}.jsonl: a row of attempt ${String(row.attempt_id)} lies in the record range of ${range.id}`);
        inRange[f].push(row);
      }
    }
    if (bytes.length > at) soft(`${f}.jsonl has ${bytes.length - at} bytes after the last attempt record (rows appended later, or an attempt still running)`);
  }

  // Requests: sent before completed, same attempt and cell, retries linked to an earlier request of the same turn.
  const requests = inRange.requests as unknown as RequestRow[];
  const sentRows = requests.filter((r): r is SentRow => r.phase === 'sent'), doneRows = requests.filter((r): r is CompletedRow => r.phase === 'completed');
  const sent = unique(sentRows, r => r.request_id, `${name} sent request`, x.problems), done = unique(doneRows, r => r.request_id, `${name} completed request`, x.problems);
  const order = new Map(requests.map((r, i) => [`${r.phase}:${r.request_id}`, i]));
  for (const row of sent.values()) {
    if (x.global.requests.has(row.request_id)) p(`request ${row.request_id} also sent in ${x.global.requests.get(row.request_id)}`);
    x.global.requests.set(row.request_id, name);
    if (!started.has(row.attempt_id) || row.cell !== cellOf(row.attempt_id)) p(`request ${row.request_id} names attempt ${row.attempt_id} / cell ${row.cell}, which do not match`);
    if (row.parent_request_id) {
      const parent = sent.get(row.parent_request_id);
      if (!parent || parent.attempt_id !== row.attempt_id || parent.turn !== row.turn || (order.get(`sent:${parent.request_id}`) ?? Infinity) > (order.get(`sent:${row.request_id}`) ?? -1) || row.retry !== parent.retry + 1) p(`request ${row.request_id}: retry of ${row.parent_request_id}, which is not an earlier request of the same attempt and turn`);
    }
  }
  for (const row of done.values()) {
    const s = sent.get(row.request_id);
    if (!s || s.attempt_id !== row.attempt_id || s.cell !== row.cell || (order.get(`sent:${row.request_id}`) ?? Infinity) > (order.get(`completed:${row.request_id}`) ?? -1)) p(`request ${row.request_id}: completed row disagrees with its sent row`);
  }

  // Tool calls and atomic actions; one terminal row per dispatch in a normally ended attempt.
  const actions = inRange.actions;
  const calls = unique(actions.filter(r => r.type === 'call'), r => String(r.action_id), `${name} call`, x.problems);
  const dispatched = new Map<string, number>(), terminal = new Map<string, { attempt: string; n: number }>(), dispatchSeq = new Set<string>();
  for (const row of actions) {
    const aid = String(row.attempt_id);
    if (row.type !== 'call' && row.type !== 'atomic' && row.type !== 'wait') { p(`action row ${String(row.action_id)} has no known type`); continue; }
    if (!started.has(aid) || row.cell !== cellOf(aid)) { p(`action row ${String(row.action_id)} names attempt ${aid} / cell ${String(row.cell)}, which do not match`); continue; }
    if (row.type === 'call') {
      if (x.global.calls.has(String(row.action_id))) p(`call ${String(row.action_id)} also in ${x.global.calls.get(String(row.action_id))}`);
      x.global.calls.set(String(row.action_id), name);
      const req = done.get(String(row.request_id ?? ''));
      if (!req || req.attempt_id !== aid || req.outcome !== 'ok' || sent.get(req.request_id)?.turn !== row.turn) p(`call ${String(row.action_id)} follows request ${String(row.request_id)}, which is not an answered request of its attempt and turn`);
    } else if (row.type === 'atomic') {
      const key = `${String(row.action_id)} step ${String(row.step)}`;
      if (!['dispatch', 'result', 'not_dispatched'].includes(String(row.phase))) p(`atomic row of ${String(row.action_id)} has phase ${String(row.phase)}`);
      if (row.phase === 'dispatch') {
        const k = `${aid}:${String(row.seq)}`;
        if (dispatchSeq.has(k)) p(`atomic dispatch seq ${String(row.seq)} repeated in attempt ${aid}`);
        dispatchSeq.add(k);
        dispatched.set(String(row.action_id), (dispatched.get(String(row.action_id)) ?? 0) + 1);
        if (!terminal.has(key)) terminal.set(key, { attempt: aid, n: 0 });
      }
      if (row.phase === 'result') terminal.set(key, { attempt: aid, n: (terminal.get(key)?.n ?? 0) + 1 });
    }
  }
  for (const call of calls.values()) if ((dispatched.get(String(call.action_id)) ?? 0) !== call.dispatched_atomic) p(`call ${String(call.action_id)} says ${String(call.dispatched_atomic)} atomic actions, ${dispatched.get(String(call.action_id)) ?? 0} were dispatched`);
  for (const [key, t] of terminal) if (t.n !== 1 && !quarantined.has(t.attempt)) p(`attempt ${t.attempt}: dispatch ${key} has ${t.n} result rows (one terminal state per dispatch)`);
  for (const row of ended.values()) {
    if (!row.counts) continue;
    const mine = <T extends Row>(list: T[]) => list.filter(r => r.attempt_id === row.attempt_id);
    const rowsSay = { requests: mine(sentRows as unknown as Row[]).length, tool_calls: mine([...calls.values()]).length, micro_actions: mine(actions.filter(a => a.type === 'atomic' && a.phase === 'dispatch')).length };
    for (const [key, value] of Object.entries(rowsSay)) if (row.counts[key as keyof typeof rowsSay] !== value) p(`attempt ${row.attempt_id} says ${key} ${row.counts[key as keyof typeof rowsSay]}, the rows say ${value}`);
  }
  for (const row of [...inRange.observations, ...inRange.resources]) if (!started.has(String(row.attempt_id)) || row.cell !== cellOf(String(row.attempt_id))) p(`observation/resource row names attempt ${String(row.attempt_id)} / cell ${String(row.cell)}, which do not match`);

  // Verdicts (bound to attempt records) and cell seals.
  const verdictIds = unique(verdicts, v => v.verdict_id, `${name} verdict id`, x.problems);
  unique(verdicts, v => v.attempt_id, `${name} verdict for attempt`, x.problems);
  const versions = new Set(manifests.map(m => m.verifier_version));
  for (const v of verdicts) {
    if (x.global.verdicts.has(v.verdict_id)) p(`verdict ${v.verdict_id} also in ${x.global.verdicts.get(v.verdict_id)}`);
    x.global.verdicts.set(v.verdict_id, name);
    const record = records.get(v.attempt_id);
    if (!record) { p(`verdict ${v.verdict_id} for attempt ${v.attempt_id}, which has no attempt record`); continue; }
    if (v.cell !== cellOf(v.attempt_id) || v.index_sha256 !== record.sha256 || !versions.has(v.verifier_version)) p(`verdict ${v.verdict_id} does not match its attempt's cell, record digest or the run's verifier version`);
  }
  for (const seal of cellSeals.values()) {
    const v = verdictIds.get(seal.verdict_id), tries = [...started.values()].filter(a => a.cell === seal.cell);
    const live = tries.filter(a => !quarantined.has(a.attempt_id)), decided = live.at(-1) ?? tries.at(-1);
    if (!v || v.attempt_id !== seal.attempt_id || v.cell !== seal.cell || v.success !== seal.success || v.verifiable !== seal.verifiable || v.business !== seal.business || v.protocol !== seal.protocol || v.index_sha256 !== seal.index_sha256) p(`cell ${seal.cell} sealed on a verdict that does not match`);
    if (decided?.attempt_id !== seal.attempt_id || seal.attempts !== tries.length) p(`cell ${seal.cell} sealed on attempt ${seal.attempt_id}, not on its last attempt of ${tries.length}`);
    // Review r7 §2.1: the claim's epoch is the epoch its session held (its manifest and its lock record agree).
    const claim = parseJson<Claim>(x.snap.files.get(`claims/${sha256(seal.cell).slice(0, 40)}.json`));
    const claimHolder = claim ? parseJson<ShardHolder>(x.snap.files.get(`locks/w${worker}/epoch-${String(claim.epoch).padStart(6, '0')}.json`)) : null;
    if (!claim || claim.cell !== seal.cell || claim.worker !== worker || !sessions.has(claim.session_id)) p(`cell ${seal.cell} sealed without a claim of this shard by one of its sessions`);
    else if (sessions.get(claim.session_id)!.epoch !== claim.epoch || claimHolder?.session_id !== claim.session_id) p(`cell ${seal.cell}: its claim names epoch ${claim.epoch}, which session ${claim.session_id} did not hold`);
  }
  // Tasks that could not run here: planned tasks of this shard, none of whose cells was started.
  const dependencies = new Map<string, DependencyRow>(), touched = new Set([...started.values()].map(r => x.cells.get(r.cell)?.coords.task_id));
  for (const row of read<DependencyRow>('dependencies.jsonl')) {
    const mine = [...x.owned].filter(key => x.cells.get(key)?.coords.task_id === row.task_id).length;
    if (row.type !== 'task_blocked' || !mine || !row.reasons?.length) p(`dependencies.jsonl: a row for task ${String(row.task_id)}, which is not a planned task of this shard, or without a reason`);
    else if (touched.has(row.task_id)) p(`task ${row.task_id} is listed as blocked (${row.reasons[0]}) and has attempts`);
    dependencies.set(row.task_id, row);
  }
  return { name, worker, dependencies, attempts, requests, actions, observations: inRange.observations, resources: inRange.resources, verdicts, manifests, records };
}

/**
 * Review r7 §2.1: the holders of a shard form one chain: epoch 1 is the first holder, every later epoch took over the
 * one before it and recorded the handover (what it found in flight and parked) before it did anything.
 */
function epochChain(snap: Snapshot, shard: string, top: number): string[] {
  const out: string[] = [], name = (n: number) => `locks/${shard}/epoch-${String(n).padStart(6, '0')}`;
  for (let n = 1; n <= top; n++) {
    const holder = parseJson<ShardHolder>(snap.files.get(`${name(n)}.json`));
    if (!holder || holder.epoch !== n || holder.took_over !== (n > 1 ? n - 1 : null)) { out.push(`${shard}: epoch ${n} is missing or does not take over epoch ${n - 1}`); continue; }
    if (n === 1) continue;
    const handover = parseJson<HandoverRecord>(snap.files.get(`${name(n)}.handover.json`));
    if (!handover || handover.epoch !== n || handover.previous !== n - 1 || handover.session_id !== holder.session_id) out.push(`${shard}: epoch ${n} took the shard without a handover record`);
  }
  return out;
}

/** A Map that refuses changes once built (part of a read-only verified dataset). */
class ReadOnlyMap<K, V> extends Map<K, V> {
  private sealed = false;
  constructor(entries: Iterable<readonly [K, V]>) { super(); for (const [k, v] of entries) super.set(k, v); this.sealed = true; }
  override set(key: K, value: V): this { if (this.sealed) throw new TypeError('a verified dataset is read only'); return super.set(key, value); }
  override delete(): boolean { throw new TypeError('a verified dataset is read only'); }
  override clear(): void { throw new TypeError('a verified dataset is read only'); }
}

/** Freezes every object, array and map of a verified dataset in place (maps are replaced by read-only maps). */
function readOnly<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value) || ArrayBuffer.isView(value)) return value;
  if (value instanceof Map) return new ReadOnlyMap([...value].map(([k, v]) => [k, readOnly(v)] as const)) as unknown as T;
  for (const key of Object.keys(value)) (value as Record<string, unknown>)[key] = readOnly((value as Record<string, unknown>)[key]);
  return Object.freeze(value);
}

/**
 * Verifies a snapshot; the result is what the summary consumes. Review r7 §2.2 mutable-verified: the result is read
 * only all the way down, so nothing between the check and the tables can add, change or drop a row of it.
 */
export function verifySnapshot(snap: Snapshot, mode: LedgerMode = 'recoverable'): VerifiedDataset {
  return readOnly(verifySnapshotOnce(snap, mode));
}

function verifySnapshotOnce(snap: Snapshot, mode: LedgerMode): VerifiedDataset {
  const problems: string[] = [], warnings: string[] = [], counts: LedgerReport['counts'] = {};
  const files = snapshotFiles(snap), root = rootOf(files);
  const out = (extra: Partial<VerifiedDataset> = {}): VerifiedDataset => ({ schema: 'wm-ablation-dataset/1', root_sha256: root, files, ok: problems.length === 0, mode, problems, warnings, counts, run: null, plan: null, table: null, shards: [], billing: { transmissions: [], events: [] }, controls: [], ...extra });
  const run = parseJson<RunRecord>(snap.files.get('frozen/run.json'));
  if (!run) { problems.push('no frozen/run.json: no session has started, or the run record is not readable'); return out(); }
  // The plan, from its bytes: digest, reproducibility, and equal to the plan the run record froze (changed-plan).
  const planJson = snap.files.get('plan.json'), planJsonl = snap.files.get('plan.jsonl');
  const file = parseJson<PlanFile>(planJson);
  if (!file || !planJson || !planJsonl) { problems.push('plan: plan.json or plan.jsonl is missing'); return out({ run }); }
  if (sha256(planJson) !== run.plan.plan_json_sha256 || sha256(planJsonl) !== run.plan.plan_jsonl_sha256) problems.push('plan: plan.json / plan.jsonl are not the files the run record froze');
  if (sha256(planJsonl) !== file.cells_sha256) problems.push('plan: plan.jsonl does not match the hash in plan.json');
  let cells: PlanCell[] = [];
  try { cells = planJsonl.toString('utf8').trim().split('\n').map(line => JSON.parse(line) as PlanCell); if (canonicalJson(cells) !== canonicalJson(expandPlan(file.config))) problems.push('plan: plan.jsonl is not reproducible from its config and seed'); } catch (err) { problems.push(`plan: ${(err as Error).message}`); }
  const workers = run.sharding.workers;
  if (mode === 'publishable' && run.protocol.sha256 !== PROTOCOL_SHA256) problems.push('the run was made under another protocol version than this code checks');
  let table: PriceTable | null = parseJson<PriceTable>(snap.files.get('frozen/prices.json'));
  const priced = run.invariant.price_table as { sha256?: string } | undefined;
  if (!table || validatePriceTable(table).length) { problems.push('frozen price table is missing or invalid'); table = null; }
  else if (sha256(snap.files.get('frozen/prices.json')!) !== priced?.sha256) problems.push('frozen price table differs from the run record');

  const byKey = new Map(cells.map(c => [c.key, c]));
  const x: Omit<ShardContext, 'owned'> = { snap, run, cells: byKey, mode, problems, warnings, global: { attempts: new Map(), requests: new Map(), calls: new Map(), verdicts: new Map() } };
  const names = [...new Set([...snap.files.keys()].map(rel => /^shards\/(w\d+)\//.exec(rel)?.[1]).filter((n): n is string => Boolean(n)))].sort();
  const shards: ShardData[] = [], sealedBy = new Map<string, string>();
  for (const name of names) {
    const worker = Number(name.slice(1));
    if (worker >= workers) { problems.push(`${name}: not a shard of the fixed sharding (${workers} workers)`); continue; }
    const data = checkShard(name, worker, { ...x, owned: new Set(cellsForWorker(cells, workers, worker).map(c => c.key)) });
    shards.push(data);
    counts[name] = { attempts: data.attempts.length, requests: data.requests.length, actions: data.actions.length, verdicts: data.verdicts.length, records: data.records.size };
    for (const seal of data.attempts.filter((r): r is CellSealed => r.type === 'cell_sealed')) {
      if (sealedBy.has(seal.cell)) problems.push(`cell ${seal.cell} sealed in ${sealedBy.get(seal.cell)} and ${name}`);
      sealedBy.set(seal.cell, name);
    }
  }
  // Review r7 §2.3: the transport side's records (effect fates) are read from the same snapshot as the rows.
  const billing = table ? checkCosts(shards.map(s => ({ shard: s.name, rows: s.requests, proofs: sendProofs(effectsFromFiles(snap.files, `shards/${s.name}/${EFFECTS_DIR}/`)) })), table, problems) : { transmissions: [], events: [] };
  // Controls (review r6 §2.4 control-after-seal): only rows covered by the last controls seal, each for a recorded attempt.
  const controlBytes = snap.files.get('controls.jsonl') ?? Buffer.alloc(0);
  const controlSeals = parseRows<{ bytes: number; sha256: string }>(snap.files.get('controls.seals.jsonl')).rows, lastControlSeal = controlSeals.at(-1);
  const sealedControls = lastControlSeal && lastControlSeal.bytes <= controlBytes.length && sha256(controlBytes.subarray(0, lastControlSeal.bytes)) === lastControlSeal.sha256 ? parseRows<Row>(controlBytes.subarray(0, lastControlSeal.bytes)).rows : [];
  if (controlBytes.length && (!lastControlSeal || lastControlSeal.bytes !== controlBytes.length || !sealedControls.length)) (mode === 'publishable' ? problems : warnings).push('controls.jsonl has rows not covered by its last seal (appended after it, or changed)');
  const recorded = new Set(shards.flatMap(s => [...s.records.keys()]));
  for (const c of sealedControls) if (!recorded.has(String(c.attempt_id))) (mode === 'publishable' ? problems : warnings).push(`control ${String(c.kind)} names attempt ${String(c.attempt_id)}, which has no attempt record`);
  const tops = new Map<string, number>();
  for (const m of [...snap.files.keys()].map(rel => /^locks\/(w\d+)\/epoch-(\d{6})\.json$/.exec(rel)).filter((m): m is RegExpExecArray => m !== null)) tops.set(m[1], Math.max(tops.get(m[1]) ?? 0, Number(m[2])));
  if (mode === 'publishable') {
    for (let w = 0; w < workers; w++) if (!names.includes(`w${w}`)) problems.push(`shard w${w} is missing`);
    for (const [shard, epoch] of tops) if (!snap.files.has(`locks/${shard}/epoch-${String(epoch).padStart(6, '0')}.released`)) problems.push(`a session holds ${shard} epoch ${epoch} (running or crashed): the ledger is not closed`);
    for (const [shard, top] of tops) problems.push(...epochChain(snap, shard, top));
    const unsealed = cells.filter(cell => !sealedBy.has(cell.key)).length;
    const blocked = new Map(shards.flatMap(s => [...s.dependencies])), waiting = cells.filter(cell => !sealedBy.has(cell.key) && blocked.has(cell.coords.task_id)).length;
    if (unsealed) problems.push(`${unsealed} of ${cells.length} plan cells are not sealed${waiting ? ` (${waiting} of them wait for a missing dependency: ${blocked.size} task(s), e.g. task ${[...blocked.keys()][0]}: ${[...blocked.values()][0].reasons[0]})` : ''}`);
  }
  counts.plan = { cells: cells.length, sealed: sealedBy.size };
  return out({ run, plan: { file, cells }, table, shards, billing, controls: sealedControls });
}

/** verify-ledger on the run directory as it is now: one snapshot, verified. */
export function verifyLedger(runDir: string, mode: LedgerMode = 'recoverable'): VerifiedDataset {
  return verifySnapshot(readSnapshot(runDir), mode);
}
