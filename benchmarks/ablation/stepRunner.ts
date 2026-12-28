import { withCallSignal } from '../../src/core/callSignal.js';
import { errorPayload } from '../../src/errors.js';
import { isAtomic, toRuntimeAct, type Step, type StepKind } from './actionSchema.js';
import type { AbortCode, PageState } from './aborts.js';
import type { TargetPins, ToolBackend } from './backend.js';
import { NO_FAULTS, type Faults } from './faults.js';

/**
 * The one executor of atomic steps (review r5 §2.2). A single act is a one-step list; batch and replay are longer lists.
 * Every step is dispatched by the harness through the runtime's act / navigate / wait entry points, one at a time, so
 * there is no runtime batch on the path (and no Math.random jitter, runtime issue #153). Each step gets: the attempt's
 * deadline checked before it and passed as its abort signal, a durable ledger row before dispatch and one with its
 * result, and one outcome rule: action result, assertion result, continue or stop.
 */

/** One absolute deadline for the whole attempt (requests, actions, waits, expects). */
export class Deadline {
  readonly at: number;
  readonly signal: AbortSignal;

  constructor(ms: number, private readonly now: () => number = () => performance.now()) {
    this.at = now() + ms;
    this.signal = AbortSignal.timeout(Math.max(1, Math.ceil(ms)));
  }

  remaining(): number { return Math.max(0, this.at - this.now()); }
  expired(): boolean { return this.remaining() <= 0; }
}

/** Atomic actions left in the attempt; a call reserves all it needs or is refused. */
export class AtomicBudget {
  used = 0;
  constructor(readonly max: number) {}
  left(): number { return Math.max(0, this.max - this.used); }
}

export interface StepOutcome {
  step: number;
  kind: StepKind;
  dispatched: boolean;
  action: 'ok' | 'error' | 'not_dispatched';
  assertion: 'passed' | 'failed' | 'none';
  continued: boolean;
  code?: string;
  /** The deadline passed while the step ran: its effect may stand, its result is not adopted (review r6 §2.5). */
  late?: boolean;
  /** A wait step as one row: requested, actually waited, cut short by the deadline (review r6 §3). */
  waited?: { requested_ms: number; actual_ms: number; cancelled: boolean };
  error?: string;
  expect?: unknown;
  after?: { url?: string; title?: string };
  duration_ms: number;
}

/** Where a step comes from: a replay script (its name), or the model's own act / batch (none). */
export interface StepOrigin { script?: string }

/** Where step events go (the agent writes them to actions.jsonl). */
export interface StepSink {
  dispatching(step: number, s: Step, origin?: StepOrigin): void;
  finished(outcome: StepOutcome, s: Step): void;
}

export interface StepsResult { ok: boolean; code: string | null; dispatched: number; outcomes: StepOutcome[]; stoppedAt?: number; after?: { url?: string; title?: string } }

export interface StepContext { backend: ToolBackend; deadline: Deadline; sink: StepSink; faults?: Faults; origin?: StepOrigin }

const BLOCKING_CHALLENGES = new Set(['human_required', 'ai_recovery_required', 'human_takeover']);

type Dispatched = { after?: StepOutcome['after']; expect?: { passed?: boolean }; blocked?: boolean; download?: boolean; waited?: { requested_ms: number; actual_ms: number; cancelled: boolean } };

async function dispatch(step: Step, x: StepContext): Promise<Dispatched> {
  const remaining = x.deadline.remaining();
  if (step.kind === 'wait') {
    const requested = step.ms ?? 0, granted = Math.min(requested, Math.floor(remaining)), started = performance.now();
    await x.backend.wait({ kind: 'time', value: granted });
    return { waited: { requested_ms: requested, actual_ms: Math.round(performance.now() - started), cancelled: granted < requested } };
  }
  if (step.kind === 'navigate') {
    const nav = await x.backend.navigate(step.url!) as { url?: string; title?: string; outcome?: string; challenge?: { status?: string } | null };
    return { after: { url: nav?.url, title: nav?.title }, blocked: BLOCKING_CHALLENGES.has(String(nav?.challenge?.status)), download: nav?.outcome === 'download' };
  }
  const input = toRuntimeAct(step, x.backend.pageId);
  if (input.expect) (input.expect as { timeoutMs?: number }).timeoutMs = Math.max(0, Math.min(step.expect?.timeoutMs ?? 3000, Math.floor(remaining)));
  const out = await x.backend.act(input) as { after?: { url?: string; title?: string }; expect?: { passed?: boolean }; outcome?: string; challenge?: { status?: string } | null };
  return { after: out?.after ? { url: out.after.url, title: out.after.title } : undefined, expect: out?.expect, blocked: BLOCKING_CHALLENGES.has(String(out?.challenge?.status)), download: out?.outcome === 'download' };
}

function notDispatched(steps: Step[], from: number, code: string): StepOutcome[] {
  return steps.slice(from).map((s, i) => ({ step: from + i, kind: s.kind, dispatched: false, action: 'not_dispatched', assertion: 'none', continued: false, code, duration_ms: 0 }));
}

const refOf = (step: Step): string | null => step.target && 'ref' in step.target ? String(step.target.ref) : null;
/** An act step without a target works on whatever has focus or is scrolled: the document it was written for. */
const untargeted = (step: Step) => !step.target && step.kind !== 'navigate' && step.kind !== 'wait';

/**
 * Review r6 §2.6 state guard after each dispatched step: a passed deadline, a download, another page end the call (one
 * taxonomy, aborts.ts, for a single act, a batch and a replay script).
 */
function abortAfter(out: Dispatched, before: PageState, now: PageState, x: StepContext): AbortCode | null {
  if (x.deadline.expired()) return 'DEADLINE';
  if (out.download || now.downloads > before.downloads) return 'ABORT_DOWNLOAD';
  if (now.pages > before.pages) return 'ABORT_NEW_PAGE';
  return null;
}

/**
 * Review r6 §2.6 guard before a later step of the same call: every ref of the call was handed out before the call, so
 * a ref step goes only to the very node that ref named when the call began (pinned then); an untargeted step only into
 * the document the call expects (the start document, or the one its own navigate step loaded). Direct targets
 * (role/name/text/selector) are resolved afresh at dispatch by design.
 */
async function staleBefore(step: Step, pins: TargetPins | null, expected: string, now: PageState): Promise<boolean> {
  const ref = refOf(step);
  if (ref) return pins ? !(await pins.same(ref)) : false;
  return untargeted(step) && now.document !== expected;
}

export async function runSteps(steps: Step[], x: StepContext): Promise<StepsResult> {
  const outcomes: StepOutcome[] = [];
  let dispatched = 0, after: StepOutcome['after'];
  const faults = x.faults ?? NO_FAULTS;
  const later = [...new Set(steps.slice(1).map(refOf).filter((ref): ref is string => ref !== null))];
  const pins = later.length ? await x.backend.pinTargets(later) : null;
  // Review r7 §2.4: page and download events are latched for the whole call against its start, so an event that lands
  // between two steps (after one step's end state was read) still stops the call before the next step.
  const start = await x.backend.pageState();
  let expected = start.document;
  const stop = (i: number, code: string, last: StepOutcome | null): StepsResult => {
    const rest = notDispatched(steps, last ? i + 1 : i, last ? 'STOPPED' : code);
    rest.forEach((o, k) => x.sink.finished(o, steps[(last ? i + 1 : i) + k]));
    return { ok: false, code, dispatched, outcomes: [...outcomes, ...rest], stoppedAt: i, after };
  };
  try {
    for (const [i, step] of steps.entries()) {
      const r = await runOne(i, step);
      if (r) return r;
    }
  } finally { await pins?.release(); }
  return { ok: true, code: null, dispatched, outcomes, after };

  async function runOne(i: number, step: Step): Promise<StepsResult | null> {
    if (x.deadline.expired()) return stop(i, 'DEADLINE', null);
    const before = await x.backend.pageState();
    if (before.downloads > start.downloads) return stop(i, 'ABORT_DOWNLOAD', null);
    if (before.pages > start.pages) return stop(i, 'ABORT_NEW_PAGE', null);
    if (i > 0 && await staleBefore(step, pins, expected, before)) return stop(i, 'ABORT_STALE_TARGET', null);
    x.sink.dispatching(i, step, x.origin);
    if (isAtomic(step)) { dispatched++; faults.at('atomic.dispatched'); }
    let outcome: StepOutcome;
    // Review r7 §2.4: the pre-registration (dispatch row) is a reservation; the clock is read again before the real
    // dispatch, and a step whose deadline passed meanwhile never reaches the backend (its one result row says so).
    if (x.deadline.expired()) {
      outcome = { step: i, kind: step.kind, dispatched: true, action: 'not_dispatched', assertion: 'none', continued: false, code: 'DEADLINE', duration_ms: 0 };
      outcomes.push(outcome);
      x.sink.finished(outcome, step);
      return stop(i, 'DEADLINE', outcome);
    }
    const started = performance.now();
    try {
      const out = await withCallSignal(x.deadline.signal, () => dispatch(step, x));
      const assertion = out.expect ? (out.expect.passed ? 'passed' : 'failed') : 'none';
      const now = await x.backend.pageState();
      if (step.kind === 'navigate') expected = now.document;
      const blocked = Boolean(out.blocked), abort = blocked ? null : abortAfter(out, before, now, x);
      const code = blocked ? 'CHALLENGE' : abort ?? (assertion === 'failed' ? 'EXPECT_FAILED' : undefined);
      outcome = {
        step: i, kind: step.kind, dispatched: true, action: blocked ? 'error' : 'ok', assertion, continued: !code,
        ...(code ? { code } : {}), ...(abort === 'DEADLINE' ? { late: true } : {}), ...(out.waited ? { waited: out.waited } : {}),
        ...(out.expect ? { expect: out.expect } : {}), ...(out.after ? { after: out.after } : {}), duration_ms: Math.round(performance.now() - started)
      };
      if (out.after) after = out.after;
    } catch (err) {
      const payload = errorPayload(err);
      const late = x.deadline.expired();
      outcome = { step: i, kind: step.kind, dispatched: true, action: 'error', assertion: 'none', continued: false, code: late ? 'DEADLINE' : payload.code ?? 'ERROR', ...(late ? { late: true } : {}), error: String(payload.error ?? '').slice(0, 300), duration_ms: Math.round(performance.now() - started) };
    }
    outcomes.push(outcome);
    x.sink.finished(outcome, step);
    return outcome.continued ? null : stop(i, outcome.code ?? 'ERROR', outcome);
  }
}

/** What the model sees of one step: the same object whether it came from act or from a batch (a step never sent says so). */
export function presentStep(o: StepOutcome): Record<string, unknown> {
  return { step: o.step, kind: o.kind, ok: o.continued, ...(o.dispatched && o.action !== 'not_dispatched' ? {} : { dispatched: false }), ...(o.expect ? { expect: o.expect } : {}), ...(o.code ? { code: o.code } : {}), ...(o.error ? { error: o.error } : {}) };
}
