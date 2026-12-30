import type { AttemptRow } from '../attempts.js';
import { canonicalSha256 } from '../canonical.js';
import { GAP_STATES, type EventState } from '../costs.js';
import type { BusinessOutcome, ProtocolOutcome, VerdictRow } from '../types.js';
import type { VerifiedDataset } from '../verifyLedger.js';
import { replayGap } from '../replayAdmission.js';
import { registrationAdmission, runAdmission, runRoute } from './admission.js';
import { analysisSha, type AnalysisSpec } from './spec.js';

/**
 * The paired fact layer (review r6 §7.2). Question: for every plan cell, what happened, what did it cost and where is
 * the evidence? Invariants:
 * - Input is a VerifiedDataset only (the immutable snapshot verify-ledger checked, 2c); facts are formal only when it
 *   verified as publishable without problems. Nothing here reads a run directory.
 * - Left join from the plan: one row per planned cell, started or not; a cell's cost is every attempt's cost
 *   (quarantined and failed attempts included); an attempt without a seal leaves the cell unsealed with its known cost
 *   counted as sunk; unknown costs are counted as gaps, never as 0.
 * - Every row points back to its evidence: attempt ids, request ids, verdict id, attempt record digest.
 * - A billing event is allocated to at most one cell, for exactly its own amount.
 * - Review r8 §2: formal only under the one admission predicate (admission.ts: run and registration level); the route
 *   of a cell is the one the verified run record names, its cluster the registered one (null when none: no fallback);
 *   an amount exists only in the currency its priced events carry (cellCost: another currency is missing, never 0;
 *   a zero needs a proof: no request, or every request proven not sent).
 */

export const PAIR_FIELDS = ['study', 'release', 'benchmark', 'task_id', 'seed_position', 'rep', 'model'] as const;
export const pairKey = (c: Record<(typeof PAIR_FIELDS)[number], string | number>) => PAIR_FIELDS.map(f => encodeURIComponent(String(c[f]))).join('/');

export interface ObservationTotals { observed: number; eligible: number; asked: number; hit: number; fallback: Record<string, number> }

export interface CellFact {
  key: string; pair_key: string; block: string; order: number;
  study: string; release: string; benchmark: string; task_id: string; seed_position: number; rep: number; model: string; arm: string;
  cluster: string | null; stratum: string | null; route: string | null;
  /** The batch (dataset root) the cell comes from (cross-batch analysis). */
  batch_root: string;
  /** The initial state the run record froze for this task and seed position (null when the record has none). */
  expected_initial_sha256: string | null;
  /** Why its task could not run where the run ran (a site not deployed, ...); null when it could. */
  missing_dependency: string | null;
  /** A replay arm whose library is not known to transfer (replayAdmission.ts): no formal figure; null for every other cell. */
  replay_gap: string | null;
  started: boolean; sealed: boolean;
  business: BusinessOutcome | null; protocol: ProtocolOutcome | null; strict: boolean | null; verifiable: boolean | null;
  official: number | null; integrity: boolean | null; infrastructure: boolean | null; conflict: string | null;
  attempts: string[]; quarantined: number; verdict_id: string | null; index_sha256: string | null;
  initial_sha256: string[]; models_reported: string[];
  /** Reported models that are neither the plan model, its provider model nor a reported name the price table lists. */
  models_unexpected: string[];
  request_ids: string[];
  /** Priced billing events allocated to this cell, nano-currency as decimal strings, per currency. */
  cost: Record<string, string>;
  /** Currencies of the priced events of this cell (an amount in any other currency is missing, review r8 §2.2). */
  cost_currencies: string[];
  /** Why a cell without a priced event costs 0: it sent no request, or every request was proven never sent. */
  zero_proof: 'no_request' | 'not_sent' | null;
  cost_gaps: number;
  cost_gap_states: Partial<Record<EventState, number>>;
  /**
   * Review r8 §2.4 table 3: a dispatch row is a reservation; one whose clock ran out before the real dispatch (result
   * action not_dispatched, DEADLINE) never reached the backend and is not a dispatch. dispatched = reserved − withdrawn;
   * unknown = dispatched − confirmed − failed; tail = steps after a stop, recorded not dispatched.
   */
  counts: { requests: number; turns: number; tool_calls: number; refused_calls: number; atomic_reserved: number; atomic_withdrawn: number; atomic_dispatched: number; atomic_confirmed: number; atomic_failed: number; atomic_unknown: number; atomic_tail_not_dispatched: number; waits: number };
  time: { timed_attempts: number; untimed_attempts: number; wall_ms: number; model_ms: number; backoff_ms: number; tool_ms: number; other_ms: number; setup_ms: number };
  dom: { observed: number; attributes_all: number; attributes_ref: number; nodes_added: number; nodes_removed: number; frames_uncovered: number; frames_partial: number };
  observations: { snapshot: ObservationTotals; read: ObservationTotals };
  not_comparable_observations: number;
  synthetic: boolean;
}

export interface AttemptFact { attempt_id: string; cell: string; shard: string; row: number; ended: boolean; outcome: string | null; quarantined: boolean; verdict_id: string | null; index_sha256: string | null; request_ids: string[] }
export interface RequestFact { request_id: string; attempt_id: string; cell: string; shard: string; turn: number; provider: string; state: string; cost: string | null; currency: string | null; event: string; synthetic: boolean }
export interface AllocationFact { event: string; state: EventState; cell: string | null; attempt_id: string | null; amount: string | null; currency: string | null; members: string[] }

export interface FactSet {
  schema: 'wm-ablation-facts/2';
  root_sha256: string;
  /** Every dataset root the facts come from (one for a batch, several for the cross-batch analysis). */
  roots: string[];
  analysis_sha256: string;
  formal: boolean;
  reasons: string[];
  synthetic: boolean;
  cells: CellFact[];
  attempts: AttemptFact[];
  requests: RequestFact[];
  allocations: AllocationFact[];
}

const emptyObs = (): ObservationTotals => ({ observed: 0, eligible: 0, asked: 0, hit: 0, fallback: {} });
type Row = Record<string, unknown>;

/** The cell's amount in one reporting currency: null when its priced events carry another currency (missing). */
export function cellCost(c: CellFact, currency: string): bigint | null {
  if (c.cost_currencies.some(x => x !== currency)) return null;
  return BigInt(c.cost[currency] ?? '0');
}

export function buildFacts(ds: VerifiedDataset, spec: AnalysisSpec, options: { rawManifest?: () => Buffer } = {}): FactSet {
  const run = runAdmission(ds), registration = registrationAdmission(ds, spec, options);
  const reasons: string[] = [...run.reasons, ...registration.reasons];
  if (!ds.plan) reasons.push('the dataset has no plan');
  const witnesses = new Map(((ds.run?.invariant?.witnesses ?? []) as Array<{ task_id: string; position: number; initial_sha256: string }>).map(w => [`${w.task_id}\0${w.position}`, w.initial_sha256]));
  const routes = new Map<string, string | null>(), allowed = new Map<string, Set<string>>();
  const modelEntries = (ds.run?.invariant?.models ?? []) as Array<{ model: string; options?: { provider_model?: string } }>;
  for (const model of new Set((ds.plan?.cells ?? []).map(pc => pc.coords.model))) {
    routes.set(model, runRoute(ds, model));
    const priced = ds.table?.models?.[model];
    allowed.set(model, new Set([model, ...(modelEntries.find(m => m.model === model)?.options?.provider_model ? [modelEntries.find(m => m.model === model)!.options!.provider_model!] : []), ...(priced?.reported_models ?? [])]));
  }
  const cells = new Map<string, CellFact>();
  for (const pc of ds.plan?.cells ?? []) {
    const c = pc.coords, where = spec.clusters?.[c.task_id];
    cells.set(pc.key, {
      key: pc.key, pair_key: pairKey(c), block: pc.block, order: pc.order,
      study: c.study, release: c.release, benchmark: c.benchmark, task_id: c.task_id, seed_position: c.seed_position, rep: c.rep, model: c.model, arm: c.arm,
      cluster: where?.cluster ?? null, stratum: where?.stratum ?? null, route: routes.get(c.model) ?? null, batch_root: ds.root_sha256,
      expected_initial_sha256: witnesses.get(`${c.task_id}\0${c.seed_position}`) ?? null,
      missing_dependency: null, replay_gap: replayGap(ds.run?.invariant, c), started: false, sealed: false, business: null, protocol: null, strict: null, verifiable: null, official: null, integrity: null, infrastructure: null, conflict: null,
      attempts: [], quarantined: 0, verdict_id: null, index_sha256: null, initial_sha256: [], models_reported: [], models_unexpected: [], request_ids: [],
      cost: {}, cost_currencies: [], zero_proof: null, cost_gaps: 0, cost_gap_states: {},
      counts: { requests: 0, turns: 0, tool_calls: 0, refused_calls: 0, atomic_reserved: 0, atomic_withdrawn: 0, atomic_dispatched: 0, atomic_confirmed: 0, atomic_failed: 0, atomic_unknown: 0, atomic_tail_not_dispatched: 0, waits: 0 },
      time: { timed_attempts: 0, untimed_attempts: 0, wall_ms: 0, model_ms: 0, backoff_ms: 0, tool_ms: 0, other_ms: 0, setup_ms: 0 },
      dom: { observed: 0, attributes_all: 0, attributes_ref: 0, nodes_added: 0, nodes_removed: 0, frames_uncovered: 0, frames_partial: 0 },
      observations: { snapshot: emptyObs(), read: emptyObs() }, not_comparable_observations: 0, synthetic: false
    });
  }
  const unplanned = new Set<string>();
  const verdicts = new Map<string, VerdictRow>(ds.shards.flatMap(s => s.verdicts.map(v => [v.verdict_id, v] as const)));
  const attemptFacts = new Map<string, AttemptFact>(), cellOfAttempt = new Map<string, CellFact>();
  for (const shard of ds.shards) for (const cell of cells.values()) { const row = shard.dependencies.get(cell.task_id); if (row) cell.missing_dependency = row.reasons.join('; '); }
  for (const shard of ds.shards) {
    shard.attempts.forEach((row: AttemptRow, i) => {
      const cell = cells.get(row.cell);
      if (!cell) { unplanned.add(row.cell); return; }
      if (row.type === 'attempt_started') {
        cell.started = true; cell.attempts.push(row.attempt_id); cellOfAttempt.set(row.attempt_id, cell);
        attemptFacts.set(row.attempt_id, { attempt_id: row.attempt_id, cell: row.cell, shard: shard.name, row: i, ended: false, outcome: null, quarantined: false, verdict_id: null, index_sha256: null, request_ids: [] });
      } else if (row.type === 'attempt_ended') {
        const a = attemptFacts.get(row.attempt_id); if (a) { a.ended = true; a.outcome = row.outcome; }
        cell.time.setup_ms += row.setup_ms ?? 0;
        if (!row.timings || row.counts === null) cell.time.untimed_attempts++;
        else {
          const t = row.timings;
          cell.time.timed_attempts++; cell.time.wall_ms += t.wall_ms; cell.time.model_ms += t.model_wait_ms; cell.time.backoff_ms += t.backoff_ms ?? 0; cell.time.tool_ms += t.tool_ms;
          cell.time.other_ms += t.wall_ms - t.model_wait_ms - (t.backoff_ms ?? 0) - t.tool_ms;
        }
      } else if (row.type === 'attempt_quarantined') {
        cell.quarantined++; const a = attemptFacts.get(row.attempt_id); if (a) a.quarantined = true;
      } else if (row.type === 'cell_sealed' && !cell.sealed) {
        const v = verdicts.get(row.verdict_id);
        Object.assign(cell, { sealed: true, business: row.business, protocol: row.protocol, strict: row.success, verifiable: row.verifiable, verdict_id: row.verdict_id, index_sha256: row.index_sha256, official: v?.official ?? null, integrity: v?.integrity ?? null, infrastructure: v?.infrastructure ?? null, conflict: v?.conflict ?? null });
        const a = attemptFacts.get(row.attempt_id); if (a) { a.verdict_id = row.verdict_id; a.index_sha256 = row.index_sha256; }
      }
    });
    for (const [attemptId, record] of shard.records) {
      const cell = cellOfAttempt.get(attemptId), initial = record.env?.witness?.initial_sha256;
      if (cell && initial && !cell.initial_sha256.includes(initial)) cell.initial_sha256.push(initial);
    }
    for (const row of shard.requests) {
      const cell = cellOfAttempt.get(row.attempt_id);
      if (cell && row.phase === 'completed' && row.model_reported && !cell.models_reported.includes(row.model_reported)) {
        cell.models_reported.push(row.model_reported);
        if (ds.table && !allowed.get(cell.model)?.has(row.model_reported)) cell.models_unexpected.push(row.model_reported);
      }
    }
    for (const row of shard.actions as Row[]) {
      const cell = cellOfAttempt.get(String(row.attempt_id));
      if (!cell) continue;
      if (row.type === 'call') { cell.counts.tool_calls++; if (row.refused) cell.counts.refused_calls++; }
      if (row.type === 'wait') cell.counts.waits++;
      if (row.type === 'atomic' && row.phase === 'dispatch') cell.counts.atomic_reserved++;
      if (row.type === 'atomic' && row.phase === 'result') { if (row.action === 'ok') cell.counts.atomic_confirmed++; else if (row.action === 'not_dispatched') cell.counts.atomic_withdrawn++; else cell.counts.atomic_failed++; }
      if (row.type === 'atomic' && row.phase === 'not_dispatched') cell.counts.atomic_tail_not_dispatched++;
    }
    for (const row of shard.observations as Row[]) {
      const cell = cellOfAttempt.get(String(row.attempt_id));
      if (!cell) continue;
      if (row.type === 'tool_observation' && (row.kind === 'snapshot' || row.kind === 'read') && typeof row.eligible === 'boolean') {
        const o = cell.observations[row.kind], asked = Boolean((row.requested as Record<string, boolean> | undefined)?.[row.kind === 'snapshot' ? 'since' : 'ifNoneMatch']);
        o.observed++; if (row.eligible) o.eligible++;
        if (asked) { o.asked++; if (row.mode !== 'full') o.hit++; }
        if (typeof row.fallback_reason === 'string') o.fallback[row.fallback_reason] = (o.fallback[row.fallback_reason] ?? 0) + 1;
      }
      if (row.type === 'tool_observation' && row.reachability && !(row.reachability as { comparable: boolean }).comparable) cell.not_comparable_observations++;
      if (row.type === 'dom') {
        cell.dom.observed++;
        for (const k of ['attributes_all', 'attributes_ref', 'nodes_added', 'nodes_removed'] as const) cell.dom[k] += Number(row[k]) || 0;
        cell.dom.frames_uncovered += (row.frames_uncovered as unknown[] | undefined)?.length ?? 0;
        cell.dom.frames_partial += (row.frames_partial as unknown[] | undefined)?.length ?? 0;
      }
    }
  }
  for (const cell of cells.values()) {
    cell.counts.atomic_dispatched = cell.counts.atomic_reserved - cell.counts.atomic_withdrawn;
    cell.counts.atomic_unknown = Math.max(0, cell.counts.atomic_dispatched - cell.counts.atomic_confirmed - cell.counts.atomic_failed);
  }
  // An attempt without an end row (quarantined after a crash) is untimed, never 0 ms (review r6 §7.3 S3).
  for (const a of attemptFacts.values()) if (!a.ended) cellOfAttempt.get(a.attempt_id)!.time.untimed_attempts++;
  const requests: RequestFact[] = [];
  for (const t of ds.billing.transmissions) {
    const cell = cellOfAttempt.get(t.attempt_id);
    requests.push({ request_id: t.request_id, attempt_id: t.attempt_id, cell: t.cell, shard: t.shard, turn: t.turn, provider: t.provider, state: t.state, cost: t.cost === null ? null : t.cost.toString(), currency: t.currency, event: t.event, synthetic: t.synthetic });
    attemptFacts.get(t.attempt_id)?.request_ids.push(t.request_id);
    if (!cell) continue;
    cell.request_ids.push(t.request_id); cell.counts.requests++; if (t.replied) cell.counts.turns++;
    if (t.synthetic) cell.synthetic = true;
  }
  const allocations: AllocationFact[] = [];
  for (const e of ds.billing.events) {
    const allocatedCell = e.allocated ? cells.get(e.allocated.cell) : undefined;
    const priced = e.state === 'priced' && e.cost !== null && e.currency !== null;
    allocations.push({ event: e.event, state: e.state, cell: e.allocated?.cell ?? null, attempt_id: e.allocated?.attempt_id ?? null, amount: priced && e.allocated ? e.cost!.toString() : null, currency: priced ? e.currency : null, members: e.members });
    if (priced && allocatedCell) {
      allocatedCell.cost[e.currency!] = (BigInt(allocatedCell.cost[e.currency!] ?? '0') + e.cost!).toString();
      if (!allocatedCell.cost_currencies.includes(e.currency!)) allocatedCell.cost_currencies.push(e.currency!);
    }
    if (GAP_STATES.includes(e.state) || (priced && !e.allocated)) {
      for (const cell of new Set(e.attempts.map(a => cellOfAttempt.get(a)).filter((c): c is CellFact => Boolean(c)))) {
        cell.cost_gaps++; cell.cost_gap_states[e.state] = (cell.cost_gap_states[e.state] ?? 0) + 1;
      }
    }
  }
  for (const cell of cells.values()) {
    if (cell.cost_currencies.length || cell.cost_gaps) continue;
    const states = requests.filter(r => r.cell === cell.key).map(r => r.state);
    cell.zero_proof = !states.length ? 'no_request' : states.every(s => s === 'not_sent') ? 'not_sent' : null;
  }
  if (unplanned.size) reasons.push(`${unplanned.size} cell(s) in the ledger are not in the plan`);
  const synthetic = requests.some(r => r.synthetic);
  return { schema: 'wm-ablation-facts/2', root_sha256: ds.root_sha256, roots: [ds.root_sha256], analysis_sha256: analysisSha(spec), formal: reasons.length === 0, reasons, synthetic, cells: [...cells.values()], attempts: [...attemptFacts.values()], requests, allocations };
}

/** A digest of the facts (what the tables were computed from), for the tables' index. */
export const factsSha = (f: FactSet) => canonicalSha256({ root: f.root_sha256, analysis: f.analysis_sha256, cells: f.cells, attempts: f.attempts, requests: f.requests, allocations: f.allocations });
