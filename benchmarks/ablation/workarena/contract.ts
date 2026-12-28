import { atomicCount, type Step } from '../actionSchema.js';
import type { Curriculum } from './curriculum.js';

/**
 * WorkArena adapter contract and lifecycle (review r6 §7.1 A2). Question: how does one attempt drive the official
 * WorkArena task without changing its semantics? Invariants:
 * - The Python side (BrowserGym env at 2706238, WorkArena task at e885130, Playwright 1.44.0) holds the only env, task,
 *   page and chat. One reset per attempt, with the official seed from the curriculum table (never the position).
 * - Every act, navigate, explicit wait and delivered answer / infeasible message is exactly one environment step
 *   (pre_step -> one Waymark atomic action -> business snapshot -> post_step(validate) -> observation); snapshot, read,
 *   library list and refused calls advance nothing in the environment (they cost model turns and tool budget only).
 * - Two budgets checked before a call: the harness atomic budget and the environment's 15-step limit. A call that
 *   needs more of either than is left is refused whole (0 dispatched). During a call, a step that comes back
 *   terminated or truncated, failed, or opened a second page stops the suffix (recorded not dispatched).
 * - An op_id is sent at most once into the environment: a resend after a transport failure returns the first receipt
 *   and consumes no step. After the environment ended the episode, no step and no answer is fabricated.
 * - finish() once (restricted score and environment index refs go to the judge channel, never to the policy), close()
 *   once in every case; a teardown that is not confirmed quarantines the tenant (no new episode, no re-run of the cell).
 * Offline this is exercised against a fake bridge (benchmarks/ablation/test/ablation_workarena.test.ts); no instance is contacted.
 */

/** Review r6 §5.1 StepReceipt. */
export interface StepReceipt {
  seq: number; op_id: string; dispatched: boolean;
  action: 'ok' | 'error' | 'unknown' | 'not_dispatched';
  assertion: 'passed' | 'failed' | 'none';
  env_step: number | null; terminated: boolean; truncated: boolean; code: string | null;
  /** Pages of the task context after the step (the protocol is single-tab). */
  pages: number;
}

/** What one environment step carries: a validated harness step, or the answer / infeasible message to the chat. */
export type BridgeAction = { kind: 'step'; step: Step } | { kind: 'message'; text: string; infeasible: boolean };

/** The JSONL RPC surface of the Python bridge (one request, one answer, correlated by rpc_id). */
export interface WorkArenaBridge {
  reset(p: { task_id: string; position: number; official_seed: number; attempt_id: string; epoch: number; max_steps: number }): Promise<{ episode_id: string; page_handle: string; goal: string; witness_ref: string }>;
  observe(p: { episode_id: string; kind: 'snapshot' | 'read'; window?: unknown }): Promise<{ public_observation: string; observation_id: string }>;
  step(p: { episode_id: string; seq: number; op_id: string; action: BridgeAction }): Promise<{ receipt: StepReceipt; public_feedback: string }>;
  finish(p: { episode_id: string; reason: string }): Promise<{ restricted_score_ref: string; environment_index_ref: string }>;
  close(p: { episode_id: string }): Promise<{ teardown_ok: boolean; cleanup_witness_ref: string }>;
}

/** Bridge failure as the RPC returns it (review r6 §5.1). */
export class BridgeError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly uncertain_effect: boolean, message: string) { super(message); }
}

export interface CallResult { refused: string | null; receipts: StepReceipt[]; dispatched: number; stopped: string | null }
export interface EpisodeCounters { env_steps: number; atomic: number; explicit_waits: number; messages: number; observations: number; refused_calls: number; resends: number }

export class WorkArenaEpisode {
  readonly counters: EpisodeCounters = { env_steps: 0, atomic: 0, explicit_waits: 0, messages: 0, observations: 0, refused_calls: 0, resends: 0 };
  private episode: { id: string; page: string; max_steps: number } | null = null;
  private seq = 0;
  private ended: string | null = null;
  private finished: Promise<{ restricted_score_ref: string; environment_index_ref: string }> | null = null;
  private closed: Promise<{ teardown_ok: boolean; cleanup_witness_ref: string }> | null = null;
  private readonly receipts = new Map<string, StepReceipt>();

  constructor(private readonly bridge: WorkArenaBridge, private readonly curriculum: Curriculum, private readonly attempt: { attempt_id: string; epoch: number; max_atomic: number }, private readonly tenant: { quarantined: string | null; quarantine(reason: string): void }) {}

  /** One reset per attempt, with the official seed looked up in the curriculum table. */
  async start(taskId: string, position: number): Promise<{ goal: string; page_handle: string; witness_ref: string; official_seed: number }> {
    if (this.tenant.quarantined) throw new Error(`tenant quarantined (${this.tenant.quarantined}); no new episode`);
    if (this.episode || this.closed) throw new Error('an attempt resets its environment once');
    const seed = this.curriculum.seedMapping(taskId, position);
    const r = await this.bridge.reset({ task_id: taskId, position, official_seed: seed.official_seed, attempt_id: this.attempt.attempt_id, epoch: this.attempt.epoch, max_steps: seed.max_steps });
    this.episode = { id: r.episode_id, page: r.page_handle, max_steps: seed.max_steps };
    return { goal: r.goal, page_handle: r.page_handle, witness_ref: r.witness_ref, official_seed: seed.official_seed };
  }

  private live(): { id: string; page: string; max_steps: number } {
    if (!this.episode) throw new Error('no episode: start() first');
    if (this.closed) throw new Error('the episode is closed');
    return this.episode;
  }

  envStepsLeft(): number { return Math.max(0, this.live().max_steps - this.counters.env_steps); }
  atomicLeft(): number { return Math.max(0, this.attempt.max_atomic - this.counters.atomic); }
  get endedBy(): string | null { return this.ended; }

  /** A read-only observation: no environment step. */
  async observe(kind: 'snapshot' | 'read', window?: unknown): Promise<string> {
    const e = this.live();
    this.counters.observations++;
    return (await this.bridge.observe({ episode_id: e.id, kind, window })).public_observation;
  }

  /** A refused tool call (schema, several calls in one reply): counted, nothing reaches the environment. */
  refuse(): void { this.counters.refused_calls++; }

  /** Runs one tool call's actions (a single act is a one-element list). */
  async run(actions: BridgeAction[]): Promise<CallResult> {
    const e = this.live();
    if (this.ended) { this.counters.refused_calls++; return { refused: `the environment ended the episode (${this.ended}); nothing more is sent`, receipts: [], dispatched: 0, stopped: null }; }
    const needAtomic = atomicCount(actions.flatMap(a => (a.kind === 'step' ? [a.step] : [])));
    if (actions.length > this.envStepsLeft() || needAtomic > this.atomicLeft()) {
      this.counters.refused_calls++;
      return { refused: `needs ${actions.length} environment step(s) and ${needAtomic} atomic action(s); ${this.envStepsLeft()} and ${this.atomicLeft()} left`, receipts: [], dispatched: 0, stopped: null };
    }
    const receipts: StepReceipt[] = [];
    let stopped: string | null = null;
    for (const action of actions) {
      const seq = ++this.seq, op_id = `${this.attempt.attempt_id}:${seq}`;
      if (stopped) { receipts.push({ seq, op_id, dispatched: false, action: 'not_dispatched', assertion: 'none', env_step: null, terminated: false, truncated: false, code: 'STOPPED', pages: 1 }); continue; }
      const receipt = await this.send(e.id, seq, op_id, action);
      receipts.push(receipt);
      if (receipt.terminated || receipt.truncated) { this.ended = receipt.terminated ? 'terminated' : 'truncated'; stopped = this.ended; }
      else if (receipt.pages > 1) stopped = 'ABORT_NEW_PAGE';
      else if (receipt.action !== 'ok' || receipt.assertion === 'failed') stopped = receipt.code ?? receipt.action;
    }
    return { refused: null, receipts, dispatched: receipts.filter(r => r.dispatched).length, stopped };
  }

  private async send(episodeId: string, seq: number, op_id: string, action: BridgeAction): Promise<StepReceipt> {
    let receipt: StepReceipt;
    try {
      receipt = (await this.bridge.step({ episode_id: episodeId, seq, op_id, action })).receipt;
    } catch (err) {
      if (!(err instanceof BridgeError) || !err.uncertain_effect) throw err;
      // The step may have run: resend the same op_id; the bridge answers with the first receipt and runs nothing.
      this.counters.resends++;
      receipt = (await this.bridge.step({ episode_id: episodeId, seq, op_id, action })).receipt;
    }
    if (receipt.op_id !== op_id) throw new Error(`bridge answered op ${receipt.op_id} for ${op_id}`);
    if (!this.receipts.has(op_id) && receipt.dispatched) {
      this.counters.env_steps++;
      if (action.kind === 'message') this.counters.messages++;
      else if (action.step.kind === 'wait') this.counters.explicit_waits++;
      else this.counters.atomic++;
    }
    this.receipts.set(op_id, receipt);
    return receipt;
  }

  /** The end of the episode: refs for the judge channel only. Once. */
  finish(reason: string): Promise<{ restricted_score_ref: string; environment_index_ref: string }> {
    const e = this.live();
    return this.finished ??= this.bridge.finish({ episode_id: e.id, reason });
  }

  /** Teardown, once, whatever happened; an unconfirmed teardown quarantines the tenant. */
  close(): Promise<{ teardown_ok: boolean; cleanup_witness_ref: string }> {
    if (!this.episode) return Promise.resolve({ teardown_ok: true, cleanup_witness_ref: 'no-episode' });
    return this.closed ??= this.bridge.close({ episode_id: this.episode.id }).then(
      r => { if (!r.teardown_ok) this.tenant.quarantine(`teardown of ${this.episode!.id} not confirmed`); return r; },
      err => { this.tenant.quarantine(`teardown of ${this.episode!.id} failed: ${(err as Error).message}`); return { teardown_ok: false, cleanup_witness_ref: 'failed' }; }
    );
  }
}
