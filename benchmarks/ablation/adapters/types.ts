import type { EffectAuthority } from '../authority.js';
import type { TaskIssue, TaskSpec } from '../types.js';

/**
 * Task adapter contract (review r6 §2.3, §5.1). An adapter owns an environment it hands out under one exclusive lease
 * per attempt. Each lease has its own entry point (address) that no other lease ever serves and that is retired when
 * the lease seals: a request that reaches a retired or foreign entry, carries another attempt, or arrives for a session
 * that no longer holds its shard epoch is refused and journaled as quarantined; it never reaches another attempt's
 * state. The environment enforces the attempt deadline itself (it does not wait for the executor to say stop). At the
 * end it stops new business writes first, then converges the writes it had already accepted (each receipt keeps when it
 * was accepted, committed and booked), then retires the entry and writes its own record of the attempt (initial-state
 * witness, end state, receipts, pending and quarantined requests): the executor gets a reference to it, never the
 * expected end state. A handle that is sealed or released does nothing any more. A cleanup that fails quarantines the
 * environment: no further lease is granted.
 */

/** The executor's browser context tags every request of an attempt with these headers (source binding, review r6 §2.3). */
export const ATTEMPT_HEADER = 'x-wm-attempt';
export const OP_HEADER = 'x-wm-op';

/** Decision 7: seed_position is the index of an initial state; the adapter maps it to the benchmark's own seed. */
export interface SeedMapping { position: number; official_seed: string | number | null; order: number }

/** Who an attempt is: the run, the cell, the attempt and the session that holds the shard (with its epoch). */
export interface Owner { run_id: string; cell: string; attempt_id: string; worker: number; session_id: string; epoch: number }

/** A file reference as the verifier checks it: relative path, size and SHA-256 of the bytes. */
export interface Ref { path: string; bytes: number; sha256: string }

export interface InitialWitness {
  task_id: string;
  seed: SeedMapping;
  /** SHA-256 of the canonical task definition the executor was given. */
  task_version: string;
  /** SHA-256 of the canonical initial state (the verifier compares with its frozen value). */
  initial_sha256: string;
}

/**
 * replayed: the same operation key with the same payload again; answered with the first receipt, nothing written.
 * rejected_unlabelled: no attempt or operation label; rejected_duplicate_op: the operation key was used for another
 * payload (or is still in flight); rejected_wrong_object: the form token does not name the object written to (or is
 * missing); rejected_out_of_scope: the task may not write this kind of object (review r7 §2.1, §2.4).
 * Real sites only (webarena/writeGate.ts): no_effect: the site answered and its database shows no change (a rejected
 * form, a save of the same value); unconfirmed: the request left for the site and the environment cannot say what it
 * changed (the site broke off, or its change log could not be read), so the attempt is not judgeable.
 */
export type ReceiptStatus = 'committed' | 'no_effect' | 'unconfirmed' | 'replayed' | 'rejected_after_cutoff' | 'rejected_stale_epoch' | 'rejected_not_found' | 'rejected_invalid' | 'rejected_unlabelled' | 'rejected_duplicate_op' | 'rejected_wrong_object' | 'rejected_out_of_scope' | 'abandoned';

/**
 * The environment's own record of one business write request of this lease: accepted (admitted before the cutoff, or
 * refused), committed (applied to the store) and booked (this receipt written) times; the logical object and the
 * versions before and after.
 */
export interface WriteReceipt {
  seq: number; lease_id: string; epoch: number; attempt_id: string;
  /** The harness operation (atomic dispatch) the request was issued under, as the browser context tagged it. */
  op_id: string | null;
  method: string; path: string; status: ReceiptStatus;
  accepted_at: string; committed_at: string | null; booked_at: string;
  /** The object the request's form token bound it to ("contact:c-104", "submission:new"), when it had a valid one. */
  object?: string | null;
  /** replayed: the seq of the committed receipt it repeats. */
  duplicate_of?: number;
  effect?: { kind: 'submission'; id: string; seq: number } | { kind: 'contact_write'; contact_id: string; seq: number; version_before: number; version: number } | SiteWriteEffect;
}

/** What one forwarded request changed on a real site: the rows of the site database's own change log it caused. */
export interface SiteWriteEffect { kind: 'site_write'; site: string; http_status: number; changes: Array<{ seq: number; table: string; op: string; key: string }> }

/** A request the environment refused to attribute: wrong entry, another attempt, after release, stale epoch. */
export interface QuarantinedRequest { lease_id: string | null; at: string; method: string; path: string; reason: string }

/** The environment's record of one attempt (written by the environment at seal; the verifier reads it by Ref). */
export interface EnvironmentRecord {
  schema: 'wm-ablation-env-record/1';
  benchmark: string; release: string;
  owner: Owner; lease_id: string; task_id: string; seed_position: number;
  witness: InitialWitness;
  entry: { origin: string; token_sha256: string };
  timeline: { leased_at: string; restored_at: string | null; prepared_at: string | null; deadline_at: string | null; cutoff_at: string; cutoff_reason: string; settled_at: string | null; sealed_at: string };
  initial_state: unknown; final_state: unknown; final_sha256: string;
  receipts: WriteReceipt[];
  /** Accepted before the cutoff and still not booked when the entry was retired (they were abandoned). */
  pending: number;
  quarantined: QuarantinedRequest[];
  /** This lease's rows in the environment journal (byte range of env/journal.jsonl). */
  journal: { path: string; from: number; to: number; rows: number; sha256: string };
  /** Real sites (adapters/webarena.ts): the copies, what the attempt opened, and the recorded official evaluation. */
  site?: SiteRecord;
}

/** The official evaluation as recorded on a frozen copy of the sealed end state (webarena/recorder.ts), or why not. */
export interface OfficialRecord {
  status: 'recorded' | 'unavailable';
  reason: string | null;
  /** The frozen copies, one per site of the task, and the digest of the state read back from them. */
  replicas: Array<{ site: string; replica_id: string; image_id: string }>;
  state_sha256: string | null;
  /** Endpoints the eval spec was compiled for, and live origin -> copy origin. */
  endpoints: Record<string, { origin: string; deployed: boolean; base_path?: string }> | null;
  origin_map: Record<string, string>;
  trace: Ref | null;
}

export interface SiteRecord {
  schema: 'wm-ablation-site-record/1';
  /** SHA-256 of the site lock this environment was built from (webarena/lock.ts). */
  lock_sha256: string;
  revision: string;
  replicas: Array<{ site: string; replica_id: string; image_id: string }>;
  /** Public address of each deployed site in this lease (the environment's own entry, never the container's port). */
  origins: Record<string, string>;
  principals: Record<string, string | null>;
  /** Main-frame documents the site answered to this attempt, in order (path without query). */
  documents: Array<{ site: string; path: string; status: number; at: string }>;
  /** Requests that reached a site this lease does not have. */
  missing_dependency_hits: Array<{ site: string; method: string; path: string; at: string }>;
  /** The executor's page address when the agent loop ended, as declared. */
  final_url: string | null;
  official: OfficialRecord;
}

export interface LeaseRequest {
  owner: Owner;
  task_id: string;
  seed_position: number;
  /** The shard epoch check of the owning session (claims.ShardEpoch.fence): checked when a business write arrives. */
  fence: (where: string) => void;
  /**
   * The session's effect authority (authority.ts, review r7 §2.1): every write is registered under its operation key
   * and committed only after the authority's go (epoch checked again at the commit). Without one, the adapter keeps a
   * private authority over `fence`.
   */
  authority?: EffectAuthority;
}

export interface EnvironmentLease {
  readonly lease_id: string;
  readonly owner: Owner;
  /** Puts this lease's entry into the task's initial state for its seed position. */
  restore(): Promise<void>;
  /** The public task (all the executor gets) and the initial-state witness. */
  prepare(): Promise<{ issue: TaskIssue; witness: InitialWitness }>;
  /** The environment's own deadline (performance.now() clock of this process): writes arriving after it are refused. */
  enforceDeadline(atMs: number): void;
  /** Cutoff: business writes arriving from now on are refused (and receipted as such). Idempotent. */
  stopNewActions(reason: string): void;
  /** Waits until every business write accepted before the cutoff is booked (or the timeout). */
  settle(timeoutMs?: number): Promise<{ pending: number }>;
  /**
   * Retires the entry, writes the environment record and returns it with its Ref. termination: the page address the
   * executor declared when its loop ended (a real site's official evaluation starts from it).
   */
  seal(termination?: { final_url: string | null }): Promise<{ ref: Ref; record: EnvironmentRecord }>;
  /** Ends the lease; clean false (the environment is quarantined) when the entry could not be retired. */
  release(): Promise<{ clean: boolean; quarantine_reason?: string }>;
}

/** Whether a task can run in this environment at all; a task that cannot stays in the plan and is reported. */
export interface TaskDependency { task_id: string; status: 'ready' | 'missing_dependency' | 'unsupported'; missing_sites: string[]; reasons: string[] }

export interface TaskAdapter {
  readonly benchmark: string;
  readonly release: string;
  tasks(): TaskSpec[];
  task(id: string): TaskSpec;
  /**
   * What the task needs and this environment does not have (absent: every task can run). A task that is not ready is
   * never leased; its cells stay pending and are reported as missing dependency, never dropped or counted as failures.
   */
  dependency?(taskId: string): TaskDependency;
  seedMapping(taskId: string, position: number): SeedMapping;
  /** The witness a restored lease of this task and seed position must show (frozen in the run record at the first start). */
  witnessOf(taskId: string, position: number): InitialWitness;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** One exclusive lease at a time; refused while one is held or while the environment is quarantined. */
  lease(request: LeaseRequest): Promise<EnvironmentLease>;
  /** Why the environment may not be leased again (a failed cleanup), if so. */
  readonly quarantined: string | null;
}
