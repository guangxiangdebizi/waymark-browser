import { randomUUID } from 'node:crypto';
import { usage } from '../../src/errors.js';
import { stepSummary, type Step } from './actionSchema.js';
import type { ArmSpec } from './arms.js';
import type { ToolBackend } from './backend.js';
import { canonicalJson } from './canonical.js';
import { StaleEpochError } from './claims.js';
import { NO_FAULTS, type Faults } from './faults.js';
import { sha256, type ShardLedger } from './ledger.js';
import type { LibraryView } from './library.js';
import type { MeteredFailure, ProviderMeter, RetryPolicy } from './meter.js';
import { envelopeNonce, presentError } from './present.js';
import type { ModelProvider, Sampling, ToolCall, TranscriptItem } from './providers/types.js';
import { AtomicBudget, Deadline, type StepOrigin, type StepOutcome, type StepSink } from './stepRunner.js';
import { executeTool, type ExecResult, type ObservationMemory } from './toolExec.js';
import { SYSTEM_PROMPT, toolsFor } from './tools.js';
import type { AttemptCounts, AttemptOutcome, AttemptTimings } from './types.js';

/**
 * The tool-calling loop, shared by every arm: prompt, task text, limits, retry policy, one deadline and one action
 * budget (protocol v2). Only the tool list differs (tools.ts). One tool call per reply: a reply with several calls has
 * every call refused, its request cost stays, the loop goes on. Counts are kept apart and every one of them is also a
 * ledger row: provider requests (requests.jsonl), reply turns, tool calls (actions.jsonl type "call"), atomic actions
 * (actions.jsonl type "atomic", phase "dispatch").
 */

export interface AgentLimits { maxTurns: number; maxToolCalls: number; maxMicroActions: number; timeBudgetMs: number }

/** What the executor gets of a task: the public issue (protocol environment.lease). */
export interface TaskIssue { task_id: string; intent: string; startUrl: string; allowedOrigins: string[] }

export interface AgentDeps {
  arm: ArmSpec;
  issue: TaskIssue;
  provider: ModelProvider;
  meter: ProviderMeter;
  ledger: ShardLedger;
  backend: ToolBackend;
  library: LibraryView;
  limits: AgentLimits;
  retry: RetryPolicy;
  sampling: Sampling;
  attempt: { attempt_id: string; cell: string };
  faults?: Faults;
  /** The attempt clock (started by the scheduler and enforced by the environment too); one is made when absent. */
  deadline?: Deadline;
  /** Told the operation id (attempt:seq) of each atomic action right before it is dispatched (source binding of writes). */
  onDispatch?: (op: string) => void;
}

export interface AgentResult {
  outcome: AttemptOutcome;
  stop_reason: string;
  done_status: string | null;
  answer: string | null;
  counts: AttemptCounts;
  timings: Omit<AttemptTimings, 'wall_ms'>;
  /** Executed calls with arguments (memory only; used to capture replay scripts from verified attempts). */
  executed: Array<{ tool: string; args: Record<string, unknown>; ok: boolean }>;
}

export function taskMessage(issue: Pick<TaskIssue, 'intent'>): string {
  return `Task: ${issue.intent}\nThe browser tab is already open on the start page for this task.`;
}

interface LoopState { transcript: TranscriptItem[]; counts: AttemptCounts; timings: AgentResult['timings']; executed: AgentResult['executed']; atomicSeq: number; replayed: Set<string>; observed: ObservationMemory; replayOps: Map<string, string> }

function stop(state: LoopState, outcome: AttemptOutcome, reason: string, done?: { status: string; answer: string | null }): AgentResult {
  return { outcome, stop_reason: reason, done_status: done?.status ?? null, answer: done?.answer ?? null, counts: state.counts, timings: state.timings, executed: state.executed };
}

/** What a step does, without how it is checked (expect) or timed: the identity of a replay step across tools. */
export const stepIdentity = (s: Step) => canonicalJson({ kind: s.kind, target: s.target ?? null, value: s.value ?? null, key: s.key ?? null, url: s.url ?? null });

/**
 * The operation key of a dispatched step (review r7 §2.5: committed steps are never redone through another tool). A
 * replay script's step i is "<attempt>:replay:<script>:<i>"; a later act or batch step that does exactly what a
 * dispatched script step did (same kind, target and value) carries that same key, so the environment, which commits
 * one effect per key, answers it with the first receipt and writes nothing more. Every other step is "<attempt>:<seq>".
 */
function operationOf(d: AgentDeps, state: LoopState, step: number, s: Step, origin: StepOrigin | undefined): string {
  const identity = stepIdentity(s);
  if (!origin?.script) return state.replayOps.get(identity) ?? `${d.attempt.attempt_id}:${state.atomicSeq}`;
  const op = `${d.attempt.attempt_id}:replay:${origin.script}:${step}`;
  if (!state.replayOps.has(identity)) state.replayOps.set(identity, op);
  return op;
}

/** Atomic step rows: one before dispatch (durable), one with the result; steps after a stop are "not_dispatched". */
function stepSink(d: AgentDeps, state: LoopState, action_id: string): StepSink {
  const base = { type: 'atomic', action_id, attempt_id: d.attempt.attempt_id, cell: d.attempt.cell };
  return {
    dispatching: (step: number, s: Step, origin?: StepOrigin) => {
      if (s.kind === 'wait') return;
      const seq = ++state.atomicSeq, op = operationOf(d, state, step, s, origin);
      d.ledger.write('actions', { ...base, phase: 'dispatch', seq, op, step, ...stepSummary(s), at: new Date().toISOString() }, true);
      d.onDispatch?.(op);
    },
    finished: (o: StepOutcome, s: Step) => {
      // Review r6 §3: a wait step is one row with what was asked, what was waited and whether the deadline cut it.
      if (s.kind === 'wait' && o.dispatched) { writeWait(d, action_id, o.step, o.waited, o.code ?? null); return; }
      d.ledger.write('actions', { ...base, phase: o.dispatched ? 'result' : 'not_dispatched', step: o.step, kind: o.kind, action: o.action, assertion: o.assertion, continued: o.continued, code: o.code ?? null, ...(o.late ? { late: true } : {}), duration_ms: o.duration_ms });
    }
  };
}

function writeWait(d: AgentDeps, action_id: string, step: number | null, waited: StepOutcome['waited'], code: string | null): void {
  d.ledger.write('actions', { type: 'wait', action_id, attempt_id: d.attempt.attempt_id, cell: d.attempt.cell, step, requested_ms: waited?.requested_ms ?? null, actual_ms: waited?.actual_ms ?? null, cancelled: waited?.cancelled ?? null, code });
}

/**
 * Review r7 §2.5: the commitment to a call's full parameters (values included) without the values: SHA-256 over the
 * attempt id and the canonical arguments. A replay library is frozen only from captures that hash to it.
 */
export const argsCommitment = (attemptId: string, args: Record<string, unknown>) => sha256(`${attemptId}\0${canonicalJson(args)}`);

function record(d: AgentDeps, state: LoopState, x: { action_id: string; turn: number; request_id: string; call: ToolCall; index: number; result: ExecResult; startedAt: string; duration: number }): void {
  const { result, call } = x;
  d.ledger.write('actions', {
    type: 'call', action_id: x.action_id, attempt_id: d.attempt.attempt_id, cell: d.attempt.cell, turn: x.turn, request_id: x.request_id, tool_call_id: call.id, index_in_reply: x.index,
    tool: call.name, args: result.argsSummary, args_sha256: argsCommitment(d.attempt.attempt_id, result.args), refused: result.refused, planned_atomic: result.planned, dispatched_atomic: result.dispatched, ok: result.ok, error_code: result.errorCode,
    started_at: x.startedAt, duration_ms: Math.round(x.duration), result_bytes: Buffer.byteLength(result.content), result_sha256: sha256(result.content)
  });
  if (result.waited) writeWait(d, x.action_id, null, result.waited, result.errorCode);
  if (result.observation) d.ledger.write('observations',{ type: 'tool_observation', attempt_id: d.attempt.attempt_id, cell: d.attempt.cell, turn: x.turn, action_id: x.action_id, tool_call_id: call.id, ...result.observation, result_bytes: Buffer.byteLength(result.content) });
  state.counts.tool_calls++;
  if (result.refused) state.counts.refused_calls++;
  state.counts.micro_actions += result.dispatched;
  state.timings.tool_ms += x.duration;
  if (!result.refused && call.name !== 'done') state.executed.push({ tool: call.name, args: result.args, ok: result.ok });
  state.transcript.push({ role: 'tool', callId: call.id, name: call.name, content: result.content });
}

/** Protocol turns.more_than_one: every call of a multi-call reply is refused; nothing is dispatched. */
function refuseAll(d: AgentDeps, state: LoopState, calls: ToolCall[], turn: number, request_id: string): void {
  for (const [index, call] of calls.entries()) {
    const nonce = envelopeNonce(d.attempt.attempt_id, state.counts.tool_calls);
    const { content } = presentError(usage(`One tool call per reply: this reply had ${calls.length}. None of them was run; send one call.`), nonce);
    const result: ExecResult = { content, ok: false, errorCode: 'USAGE', refused: true, planned: 0, dispatched: 0, outcomes: [], argsSummary: { multi_call_reply: calls.length }, args: {} };
    record(d, state, { action_id: randomUUID(), turn, request_id, call, index, result, startedAt: new Date().toISOString(), duration: 0 });
  }
}

export async function runAgent(d: AgentDeps): Promise<AgentResult> {
  const faults = d.faults ?? NO_FAULTS;
  const state: LoopState = {
    transcript: [{ role: 'user', content: taskMessage(d.issue) }],
    counts: { requests: 0, turns: 0, tool_calls: 0, refused_calls: 0, micro_actions: 0 },
    timings: { model_wait_ms: 0, backoff_ms: 0, tool_ms: 0 },
    executed: [], atomicSeq: 0, replayed: new Set(), observed: {}, replayOps: new Map()
  };
  const tools = toolsFor(d.arm);
  const deadline = d.deadline ?? new Deadline(d.limits.timeBudgetMs), budget = new AtomicBudget(d.limits.maxMicroActions);
  for (let turn = 1; ; turn++) {
    if (turn > d.limits.maxTurns) return stop(state, 'budget_exhausted', 'max_turns');
    if (deadline.expired()) return stop(state, 'budget_exhausted', 'time_budget');
    if (state.counts.tool_calls >= d.limits.maxToolCalls) return stop(state, 'budget_exhausted', 'max_tool_calls');
    let sent;
    try {
      sent = await d.meter.sendWithRetry(d.provider, { system: SYSTEM_PROMPT, transcript: state.transcript, tools, sampling: d.sampling }, { attempt_id: d.attempt.attempt_id, cell: d.attempt.cell, turn }, d.retry, deadline);
    } catch (err) {
      // A session that lost its shard does nothing more; that is not a provider failure of this attempt.
      if (err instanceof StaleEpochError) throw err;
      const failure = err as MeteredFailure;
      state.counts.requests += failure.requests ?? 1;
      state.timings.model_wait_ms += failure.waitedMs ?? 0;
      state.timings.backoff_ms += failure.backoffMs ?? 0;
      return stop(state, deadline.expired() ? 'budget_exhausted' : 'provider_error', deadline.expired() ? 'time_budget' : `provider:${failure.kind ?? 'error'}`);
    }
    state.counts.requests += sent.requests;
    state.counts.turns++;
    state.timings.model_wait_ms += sent.waitedMs;
    state.timings.backoff_ms += sent.backoffMs;
    const { reply } = sent;
    // Review r6 §2.5: the same clock is read when the reply arrives; a reply after the deadline keeps its cost and is
    // not acted on (its calls are not run, its done is not adopted).
    if (sent.late || deadline.expired()) return stop(state, 'budget_exhausted', 'time_budget');
    state.transcript.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls, providerState: reply.providerState });
    if (!reply.toolCalls.length) return stop(state, 'model_stopped', `finish:${reply.finish}`);
    if (reply.toolCalls.length > 1) { refuseAll(d, state, reply.toolCalls, turn, sent.request_id); continue; }
    const [call] = reply.toolCalls;
    const action_id = randomUUID(), startedAt = new Date().toISOString(), started = performance.now();
    const result = await executeTool({ arm: d.arm, backend: d.backend, library: d.library, nonce: envelopeNonce(d.attempt.attempt_id, state.counts.tool_calls), deadline, budget, sink: stepSink(d, state, action_id), allowedOrigins: d.issue.allowedOrigins, replayed: state.replayed, observed: state.observed, faults }, call);
    record(d, state, { action_id, turn, request_id: sent.request_id, call, index: 0, result, startedAt, duration: performance.now() - started });
    faults.at('tool.done');
    if (result.done) return stop(state, 'done', `done:${result.done.status}`, result.done);
    if (result.stop) return stop(state, 'budget_exhausted', result.stop);
  }
}
