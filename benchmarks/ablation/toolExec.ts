import { usage, WaymarkError } from '../../src/errors.js';
import { sha256 } from './canonical.js';
import { atomicCount, parseCall, stepSummary, type ParsedCall, type Step } from './actionSchema.js';
import type { ArmSpec } from './arms.js';
import type { Reachability, ToolBackend } from './backend.js';
import type { Faults } from './faults.js';
import type { LibraryView } from './library.js';
import { presentError, presentResult, ProtocolError } from './present.js';
import { presentStep, runSteps, type AtomicBudget, type Deadline, type StepOutcome, type StepSink } from './stepRunner.js';
import type { ToolCall } from './providers/types.js';

/**
 * Executes one model tool call for one arm under protocol v2. The call is parsed with the shared action schema (an arm
 * cannot use a key or mechanism it does not have), navigation is checked against the task's origins, the atomic
 * actions it needs are reserved from the attempt budget, and act / batch / replay run through the one step executor.
 * Refusals reach nothing in the browser and dispatch nothing.
 */

export interface ExecContext {
  arm: ArmSpec;
  backend: ToolBackend;
  library: LibraryView;
  nonce: string;
  deadline: Deadline;
  budget: AtomicBudget;
  sink: StepSink;
  allowedOrigins: readonly string[];
  /** Scripts already run in this attempt: a script runs at most once (review r6 §2.6, its committed prefix is never redone). */
  replayed: Set<string>;
  observed: ObservationMemory;
  faults?: Faults;
}

/**
 * Review r6 §1: every compact snapshot and read says, in every arm, whether an explicit delta / conditional read could
 * have hit (eligible: an earlier one of this attempt on the same document, and for read any earlier read of the same range), what it would
 * have returned (would_mode, from the content hashes), and, when the arm asked for one and got a full result, why.
 */
export interface Opportunity { document: string; eligible: boolean; would_mode: 'full' | 'delta' | 'unchanged'; fallback_reason: 'no_previous' | 'document_changed' | 'other_range' | 'content_changed' | 'runtime_full' | null }
export interface ObservationNote extends Partial<Opportunity> { kind: 'snapshot' | 'full-ax' | 'read'; requested: { since?: boolean; ifNoneMatch?: boolean }; mode: 'full' | 'delta' | 'unchanged'; reachability?: Reachability }

/** What the attempt last observed with each tool (per attempt, owned by the agent loop). */
export interface ObservationMemory { snapshot?: { document: string; hash: string }; /** Last read hash per document and range. */ reads?: Map<string, string> }

export interface ExecResult {
  content: string;
  ok: boolean;
  errorCode: string | null;
  /** Refused before reaching the browser (validation, origin, budget): nothing dispatched. */
  refused: boolean;
  planned: number;
  dispatched: number;
  outcomes: StepOutcome[];
  /** Arguments without typed values (for the ledger). */
  argsSummary: Record<string, unknown>;
  /** Parsed arguments (memory only; captured for replay libraries, never written to the ledger). */
  args: Record<string, unknown>;
  done?: { status: string; answer: string | null };
  observation?: ObservationNote;
  /** The wait tool: asked, waited, cut by the deadline (one wait row, review r6 §3). */
  waited?: StepOutcome['waited'];
  /** Set when the call ends the attempt (budget or deadline). */
  stop?: string;
}

function summarize(parsed: ParsedCall | undefined, args: Record<string, unknown>): Record<string, unknown> {
  if (!parsed) return { keys: Object.keys(args).sort() };
  if ('steps' in parsed) return { steps: parsed.steps.map(stepSummary) };
  if (parsed.tool === 'done') return { status: parsed.status, answer_length: parsed.answer?.length ?? null, answer_sha256: parsed.answer === null ? null : sha256(parsed.answer) };
  if (parsed.tool === 'replay') return parsed.action === 'run' ? { action: 'run', script: parsed.name, ...(Object.keys(parsed.params).length ? { params: Object.keys(parsed.params).sort() } : {}) } : { action: 'list' };
  if (parsed.tool === 'wait') return { kind: parsed.spec.kind, ...(parsed.spec.kind === 'time' ? { ms: parsed.spec.value } : { text_length: String(parsed.spec.value).length }) };
  return { ...parsed, tool: undefined };
}

function modeOf(value: unknown): ObservationNote['mode'] {
  const v = (value ?? {}) as { unchanged?: boolean; added?: unknown };
  return v.unchanged ? 'unchanged' : Array.isArray(v.added) ? 'delta' : 'full';
}

const hashOf = (value: unknown) => String((value as { hash?: unknown } | null)?.hash ?? '');

/**
 * The content of a compact snapshot: a full one by its text without the volatile "Snapshot: <id>" line (the runtime's
 * own hash covers that line, so two identical pages never share it); a delta or unchanged one by what the runtime said.
 */
function snapshotContent(value: unknown, mode: ObservationNote['mode'], prev: ObservationMemory['snapshot']): string {
  const v = (value ?? {}) as { id?: unknown; text?: unknown };
  if (mode === 'unchanged') return prev?.hash ?? `unchanged:${String(v.id)}`;
  if (mode === 'delta') return `delta:${String(v.id)}`;
  return sha256(String(v.text ?? '').replace(/^Snapshot: .*$/m, ''));
}

function snapshotOpportunity(memory: ObservationMemory, document: string, value: unknown, asked: boolean, mode: ObservationNote['mode']): Opportunity {
  const prev = memory.snapshot, eligible = prev?.document === document, hash = snapshotContent(value, mode, prev);
  memory.snapshot = { document, hash };
  const reason = !asked || mode !== 'full' ? null : !prev ? 'no_previous' : !eligible ? 'document_changed' : 'runtime_full';
  const would = mode !== 'full' ? mode : !eligible ? 'full' : prev!.hash === hash ? 'unchanged' : 'delta';
  return { document, eligible: eligible || mode !== 'full', would_mode: would, fallback_reason: reason };
}

/**
 * Review r7 §2.4 (table 3): a conditional read can name the hash of any earlier read of the same document and range, so
 * the baseline is kept per (document, range); reading offset 0, then 4, then 0 again leaves the third read eligible.
 */
function readOpportunity(memory: ObservationMemory, document: string, hash: string, range: string, asked: boolean, mode: ObservationNote['mode']): Opportunity {
  const reads = memory.reads ??= new Map(), key = `${document}\u0000${range}`, prev = reads.get(key);
  const any = reads.size > 0, sameDocument = [...reads.keys()].some(k => k.startsWith(`${document}\u0000`));
  reads.set(key, hash);
  const reason = !asked || mode !== 'full' ? null : !any ? 'no_previous' : !sameDocument ? 'document_changed' : prev === undefined ? 'other_range' : prev !== hash ? 'content_changed' : 'runtime_full';
  return { document, eligible: prev !== undefined, would_mode: prev !== undefined && prev === hash ? 'unchanged' : 'full', fallback_reason: reason };
}

/** Every navigate step must stay on an allowed origin (relative addresses resolve against the tab's address). */
async function checkOrigins(steps: Step[], ctx: ExecContext): Promise<void> {
  const navs = steps.filter(step => step.kind === 'navigate');
  if (!navs.length) return;
  const base = await ctx.backend.currentUrl();
  for (const step of navs) {
    let origin: string;
    try { origin = new URL(step.url!, base).origin; } catch { throw usage(`navigate: ${JSON.stringify(step.url)} is not an address.`); }
    if (!ctx.allowedOrigins.includes(origin)) throw new ProtocolError('NAVIGATION_NOT_ALLOWED', `navigate: ${origin} is not the task's site; stay on ${ctx.allowedOrigins.join(', ')}.`);
  }
}

async function runCall(parsed: { tool: string; steps: Step[]; script?: string }, ctx: ExecContext): Promise<Pick<ExecResult, 'ok' | 'errorCode' | 'planned' | 'dispatched' | 'outcomes' | 'stop'> & { value: unknown }> {
  await checkOrigins(parsed.steps, ctx);
  const planned = atomicCount(parsed.steps);
  if (planned > ctx.budget.left()) {
    throw new ProtocolError('BUDGET_EXCEEDED', `This call needs ${planned} browser actions; ${ctx.budget.left()} of ${ctx.budget.max} are left.`, 'max_micro_actions');
  }
  const result = await runSteps(parsed.steps, { backend: ctx.backend, deadline: ctx.deadline, sink: ctx.sink, faults: ctx.faults, ...(parsed.script ? { origin: { script: parsed.script } } : {}) });
  ctx.budget.used += result.dispatched;
  const place = result.after ? { url: result.after.url, title: result.after.title } : {};
  const value = parsed.tool === 'act'
    ? (({ step: _step, ...rest }) => ({ ...rest, ...place }))(presentStep(result.outcomes[0]))
    : { ...(parsed.script ? { script: parsed.script } : {}), ok: result.ok, completed: result.outcomes.filter(o => o.continued).length, total: parsed.steps.length, ...(result.stoppedAt !== undefined ? { stoppedAt: result.stoppedAt } : {}), steps: result.outcomes.map(presentStep), ...place };
  return { value, ok: result.ok, errorCode: result.code, planned, dispatched: result.dispatched, outcomes: result.outcomes, ...(result.code === 'DEADLINE' ? { stop: 'time_budget' } : {}) };
}

async function execute(parsed: ParsedCall, ctx: ExecContext): Promise<Omit<ExecResult, 'content' | 'refused' | 'argsSummary' | 'args'> & { value: unknown }> {
  const none = { ok: true, errorCode: null, planned: 0, dispatched: 0, outcomes: [] };
  switch (parsed.tool) {
    case 'act': case 'batch': case 'navigate': return await runCall(parsed, ctx);
    case 'replay': {
      if (parsed.action === 'list') return { ...none, value: { scripts: ctx.library.list() } };
      const steps = ctx.library.steps(parsed.name, ctx.arm, parsed.params);
      if (!steps) throw new WaymarkError('TARGET_NOT_FOUND', `No script named ${JSON.stringify(parsed.name)} in the frozen library; use action "list".`);
      if (ctx.replayed.has(parsed.name)) throw new ProtocolError('REPLAY_ALREADY_RUN', `Script ${JSON.stringify(parsed.name)} already ran in this attempt; the steps it dispatched stay done. Go on from where it stopped with act or batch.`);
      ctx.replayed.add(parsed.name);
      return await runCall({ tool: 'replay', steps, script: parsed.name }, ctx);
    }
    case 'snapshot': {
      if (ctx.arm.observation === 'full-ax') {
        const { value, reachability } = await ctx.backend.fullAx();
        return { ...none, value, observation: { kind: 'full-ax', requested: {}, mode: 'full', reachability } };
      }
      const { document } = await ctx.backend.pageState();
      const value = await ctx.backend.snapshot({ since: parsed.since }), mode = modeOf(value);
      return { ...none, value, observation: { kind: 'snapshot', requested: { since: Boolean(parsed.since) }, mode, ...snapshotOpportunity(ctx.observed, document, value, Boolean(parsed.since), mode) } };
    }
    case 'read': {
      const { document } = await ctx.backend.pageState();
      const value = await ctx.backend.read({ limit: parsed.limit, offset: parsed.offset, ifNoneMatch: parsed.ifNoneMatch }), mode = modeOf(value);
      const range = `${parsed.offset ?? 0}:${parsed.limit ?? 'default'}`;
      return { ...none, value, observation: { kind: 'read', requested: { ifNoneMatch: Boolean(parsed.ifNoneMatch) }, mode, ...readOpportunity(ctx.observed, document, hashOf(value), range, Boolean(parsed.ifNoneMatch), mode) } };
    }
    case 'wait': {
      const left = Math.floor(ctx.deadline.remaining()), started = performance.now();
      const requested = parsed.spec.kind === 'time' ? Number(parsed.spec.value) : parsed.spec.timeout ?? 10_000, granted = Math.min(requested, left);
      const spec = parsed.spec.kind === 'time' ? { ...parsed.spec, value: granted } : { ...parsed.spec, timeout: granted };
      const value = await ctx.backend.wait(spec);
      const waited = { requested_ms: requested, actual_ms: Math.round(performance.now() - started), cancelled: granted < requested };
      return { ...none, value, waited, ...(ctx.deadline.expired() ? { stop: 'time_budget' } : {}) };
    }
    case 'done': return { ...none, value: { ok: true }, done: { status: parsed.status, answer: parsed.answer } };
  }
}

export async function executeTool(ctx: ExecContext, call: ToolCall): Promise<ExecResult> {
  let args: Record<string, unknown> = {}, parsed: ParsedCall | undefined;
  try {
    const raw = call.argumentsText.trim() ? JSON.parse(call.argumentsText) as unknown : {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw usage('Tool arguments must be a JSON object.');
    args = raw as Record<string, unknown>;
    parsed = parseCall(ctx.arm, call.name, args);
  } catch (err) {
    const message = err instanceof SyntaxError ? usage(`Tool arguments are not complete JSON: ${err.message}`) : err;
    return refusedResult(message, ctx, summarize(undefined, args), args);
  }
  let reached = false;
  try {
    const out = await execute(parsed, { ...ctx, sink: { dispatching: (i, s, origin) => { reached = true; ctx.sink.dispatching(i, s, origin); }, finished: (o, s) => ctx.sink.finished(o, s) } });
    const { value, ...rest } = out;
    return { ...rest, content: presentResult(value, ctx.nonce), refused: false, argsSummary: summarize(parsed, args), args };
  } catch (err) {
    // A refusal from the origin or budget check, or a failed snapshot/read/wait (those reached the browser).
    const refused = !reached && ('steps' in parsed || parsed.tool === 'replay');
    if (refused) return refusedResult(err, ctx, summarize(parsed, args), args);
    const { content, code } = presentError(err, ctx.nonce);
    return { content, ok: false, errorCode: code ?? 'ERROR', refused: false, planned: 0, dispatched: 0, outcomes: [], argsSummary: summarize(parsed, args), args };
  }
}

function refusedResult(err: unknown, ctx: ExecContext, argsSummary: Record<string, unknown>, args: Record<string, unknown>): ExecResult {
  const { content, code } = presentError(err, ctx.nonce);
  return { content, ok: false, errorCode: code ?? 'USAGE', refused: true, planned: 0, dispatched: 0, outcomes: [], argsSummary, args, ...((err as { stop?: string })?.stop ? { stop: (err as { stop: string }).stop } : {}) };
}
