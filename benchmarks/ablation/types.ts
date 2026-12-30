import type { Ref, SiteRecord, WriteReceipt } from './adapters/types.js';

/**
 * Shared types of the ablation harness (#146). Nothing under src/ may import from benchmarks/; this file only
 * describes the benchmark's own data: plan cells, ledger rows and the task contract.
 */

export type ArmId = 'R' | 'L0' | 'L1' | 'L1d' | 'L1c' | 'D' | 'L2' | 'L2s' | 'L3';

/** The coordinates of one plan cell; joined they form the cell key. */
export interface CellCoords {
  study: string;
  release: string;
  benchmark: string;
  task_id: string;
  /** Index of the task's initial-state seed (0 when a task has one initial state). */
  seed_position: number;
  rep: number;
  model: string;
  arm: ArmId;
}

export interface PlanCell {
  key: string;
  /** Position in the block-randomised execution order (0-based). */
  order: number;
  /** task × seed × rep × model block this cell belongs to. */
  block: string;
  coords: CellCoords;
}

/** What the executor may know about a task. Expected end states live only with the verifier. */
export interface TaskSpec {
  id: string;
  /** The instruction given to the model, identical for every arm. */
  intent: string;
  /** Path or URL the attempt starts from. */
  start: string;
  /** Number of initial-state seeds (default 1). */
  seeds?: number;
}

/** What the executor gets of a task: the public issue of the environment lease (protocol environment.lease). */
export interface TaskIssue {
  task_id: string; intent: string; startUrl: string; allowedOrigins: string[];
  /**
   * Empty pages of the environment itself, one per allowed origin (real sites): the browser's state is read there
   * before the start page loads, because a real start page may store something by itself.
   */
  witnessUrls?: string[];
}

export type AttemptOutcome =
  | 'done'               // the model called done
  | 'model_stopped'      // the model replied without tool calls
  | 'budget_exhausted'   // turns, tool calls, micro-actions or time ran out
  | 'provider_error'     // the provider failed after the shared retry policy
  | 'harness_error';     // the harness itself failed (setup, evidence collection)

export interface AttemptCounts {
  requests: number;
  turns: number;
  /** Tool calls, refused ones included (protocol: a refused call is one failed tool call). */
  tool_calls: number;
  refused_calls: number;
  /** Atomic actions dispatched to the browser (protocol budget unit). */
  micro_actions: number;
}

export interface AttemptTimings {
  wall_ms: number;
  /** Time spent in provider requests (sum of request durations). */
  model_wait_ms: number;
  /** Time actually slept between retries (measured, not the planned backoff). */
  backoff_ms: number;
  tool_ms: number;
}

export interface DomCounts {
  attributes_all: number;
  attributes_ref: number;
  nodes_added: number;
  nodes_removed: number;
  frames_covered: string[];
  /** Frames where the observer was not running, at markStart or at cutoff. */
  frames_uncovered: Array<{ url: string; reason: string }>;
  /** Frames removed between markStart and cutoff: counted only up to their last report. */
  frames_partial: Array<{ url: string; reason: string }>;
  shadow_roots_observed: number;
}

/**
 * What the verifier judges one attempt on: the environment's record (witness, initial and end state, receipts, pending
 * and quarantined requests, cutoff) joined with the executor's declaration (outcome, done status, answer, browser
 * witness). Never page text.
 */
export interface Evidence {
  schema: 'wm-ablation-evidence/3';
  benchmark: string;
  release: string;
  task_id: string;
  seed_position: number;
  attempt_id: string;
  cell: string;
  /** The environment lease of this attempt and the shard epoch of the session that ran it. */
  lease_id: string;
  epoch: number;
  outcome: AttemptOutcome;
  stop_reason: string;
  /** done.status when the model called done ("completed" or "gave_up"), else null. */
  done_status: string | null;
  /** The model's final answer (done.answer), for question tasks. */
  answer: string | null;
  witness: { initial_sha256: string; task_version: string; seed: { position: number; official_seed: string | number | null; order: number }; browser: Record<string, unknown> | null };
  /** Adapter-defined state dumps taken at restore and at the seal after cutoff. */
  initial_state: unknown;
  final_state: unknown;
  final_sha256: string;
  /** The environment's receipts of every business write of this lease, refused and abandoned ones included. */
  receipts: WriteReceipt[];
  /** Business writes accepted before the cutoff and still not booked when the lease's entry was retired. */
  pending_writes: number;
  /** Requests the environment refused to attribute (wrong entry, another attempt, stale epoch). */
  quarantined_requests: number;
  cutoff_at: string;
  /** The environment record this evidence was taken from. */
  env_record?: Ref;
  /** Real sites: the copies, the documents opened and the recorded official evaluation. */
  site?: SiteRecord;
}

/** How the official column of a verdict came about (real benchmarks); the score is null unless status is "scored". */
export interface OfficialDetail {
  status: 'scored' | 'pending_versioned_rejudge' | 'unavailable';
  score: number | null;
  components: Array<{ component: string; status: string; score: number | null; reason: string | null; version: string }>;
  notes: string[];
  /** The page failed while the evaluator ran: kept apart from a 0. */
  infrastructure: boolean;
  /** Business and official outcome disagree; recorded, never resolved. */
  disagreement: string | null;
  termination: { done_status: string | null; raw_answer: string | null; mapping: string } | null;
  tokenizer: string | null;
  trace_sha256: string | null;
}

export interface VerdictCheck { id: string; passed: boolean }

/** Decision 4: the four outcome columns. */
export type BusinessOutcome = 'success' | 'failure' | 'not_judgeable';
export type ProtocolOutcome = 'completed' | 'not_completed';

export interface VerdictRow {
  verdict_id: string;
  attempt_id: string;
  cell: string;
  at: string;
  verifier_version: string;
  /** The immutable attempt record this verdict was decided on (review r6 §2.4). */
  index_sha256: string;
  /** Digest of every input the judgement read (review r7 §2.2); a re-ask answers only when it is unchanged. */
  inputs_sha256?: string;
  /** The evidence did not hold together (termination, witness, receipts, rows): not judgeable, and no formal table. */
  integrity: boolean;
  /** The harness or the environment failed (not the model): not judgeable, kept in the denominator and the cost. */
  infrastructure: boolean;
  /** business !== not_judgeable */
  verifiable: boolean;
  /** strict success: business success and protocol completed */
  success: boolean;
  business: BusinessOutcome;
  protocol: ProtocolOutcome;
  /** Official evaluator score, computed in the verifier process; null when there is none (official_detail says why). */
  official: number | null;
  official_detail?: OfficialDetail;
  /** Business and protocol disagree, e.g. "business success without done". */
  conflict: string | null;
  reason: string;
  checks: VerdictCheck[];
}
