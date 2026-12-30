import { AsyncLocalStorage } from 'node:async_hooks';
import { WaymarkError, usage } from '../errors.js';
import { combineSignals } from './abortRegistry.js';
import { callSignal, withCallSignal } from './callSignal.js';

/**
 * How long one call may take, as its caller set it. Everything the call does reads the same clock: waits and Playwright
 * operations are cut to what is left (`limitMs`), sleeps and input end through the call's signal, and `untilDeadline`
 * answers even when something underneath does not (#154).
 */
export interface DeadlineArgs {
  /** Milliseconds from now. */
  deadlineMs?: number;
  /** The same as a point in time: milliseconds since 1970, e.g. Date.now() + 300. */
  deadlineAt?: number;
}
interface Deadline { at: number; startedAt: number }

/** What had reached the page or the network when the time was up. `unknown`: it was on its way and gave no answer. */
export type Dispatched = 'none' | 'part' | 'all' | 'unknown';
export interface DispatchReport { dispatched: Dispatched; [detail: string]: unknown }

/** The longest a timer of Node.js can wait, about 24.8 days. A longer one would fire at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
export const timerMs = (ms: number): number => Math.min(ms, LONGEST_TIMER_MS);
/** Like setTimeout, for any length; answers with what calls it off. */
export function after(ms: number, work: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const wait = (left: number) => { timer = setTimeout(() => left > LONGEST_TIMER_MS ? wait(left - LONGEST_TIMER_MS) : work(), timerMs(Math.max(0, left))); };
  wait(ms);
  return () => clearTimeout(timer);
}
/** How long work that was told to stop may take to say what it had done. */
const GRACE_MS = 150;
const storage = new AsyncLocalStorage<Deadline>();

/** The arguments as one absolute time, which also holds in another process of this machine. */
export function deadlineOf(args: DeadlineArgs): number | undefined {
  const { deadlineMs, deadlineAt } = args;
  if (deadlineMs === undefined && deadlineAt === undefined) return undefined;
  if (deadlineMs !== undefined && deadlineAt !== undefined) throw usage('deadlineMs and deadlineAt say the same thing; pass one of them.', { deadlineMs: 5000 });
  if (deadlineMs !== undefined && !(Number.isFinite(deadlineMs) && deadlineMs >= 0 && deadlineMs <= LONGEST_TIMER_MS)) throw usage(`deadlineMs is the time this call may take in milliseconds, 0 to ${LONGEST_TIMER_MS} (the longest timer there is).`, { deadlineMs: 5000 });
  if (deadlineAt !== undefined && !(Number.isFinite(deadlineAt) && deadlineAt > 1e12 && deadlineAt <= Date.now() + LONGEST_TIMER_MS)) throw usage(`deadlineAt is a point in time in milliseconds since 1970, at most ${LONGEST_TIMER_MS} ms ahead.`, { deadlineMs: 5000 });
  return deadlineAt ?? Date.now() + deadlineMs!;
}

/** The same arguments with the time fixed, for a call that is passed on. */
export function fixDeadline<T extends DeadlineArgs>(args: T): T {
  const at = deadlineOf(args);
  if (at === undefined) return args;
  const { deadlineMs: _ms, ...rest } = args;
  return { ...rest, deadlineAt: at } as T;
}

/** When whoever runs the call gives up on it, for a call that set no time itself. It cuts nothing off here: work that can choose its pace looks at it. */
const served = new AsyncLocalStorage<number>();
export const withServerLimit = <T>(at: number, work: () => T): T => served.run(at, work);
/** What is left for the call as a whole, by its own deadline and by the limit it is served under. */
export const callTimeLeft = (): number => Math.min(timeLeft(), (served.getStore() ?? Infinity) - Date.now());

export const timeLeft = (): number => (storage.getStore()?.at ?? Infinity) - Date.now();
export const deadlinePassed = (): boolean => timeLeft() <= 0;
/** Whether something that was cut to the time left (`limitMs`) has used it up. The browser keeps that time with a clock of its own, which can be a few milliseconds ahead. */
export const usedUp = (): boolean => timeLeft() <= 10;
/** `ms`, or what is left of the call when that is less. Never 0, which Playwright takes for "no limit". */
export const limitMs = (ms: number): number => Math.max(1, timerMs(Math.min(ms, timeLeft())));

const SAYS: Record<Dispatched, string> = {
  none: 'Nothing was sent.',
  part: 'Part of it was sent before that; look at the page before you repeat it.',
  all: 'All of it was sent; only what follows it was cut short. Look at the page for the result.',
  unknown: 'It was being sent and gave no answer, so it may or may not have taken effect; look at the page before you repeat it.'
};

export function deadlineError(report: DispatchReport = { dispatched: 'none' }): WaymarkError {
  const own = storage.getStore(), elapsedMs = own ? Date.now() - own.startedAt : 0;
  return new WaymarkError('TIMEOUT', `The deadline of this call passed after ${elapsedMs} ms. ${SAYS[report.dispatched]}`, { deadline: true, elapsedMs, ...report });
}
const isDeadlineError = (error: unknown) => error instanceof WaymarkError && error.data.deadline === true;

/** Runs `work` with the caller's limit. A call inside another keeps to whichever ends first. */
export async function withDeadline<T>(args: DeadlineArgs, work: () => Promise<T>): Promise<T> {
  const asked = deadlineOf(args), outer = storage.getStore();
  if (asked === undefined || outer && outer.at <= asked) return await work();
  const stop = new AbortController(), own: Deadline = { at: asked, startedAt: Date.now() };
  return await storage.run(own, async () => {
    const timer = setTimeout(() => stop.abort(storage.run(own, () => deadlineError())), timerMs(Math.max(0, asked - Date.now())));
    try { return await withCallSignal(combineSignals(callSignal(), stop.signal), work); }
    finally { clearTimeout(timer); }
  });
}

/**
 * One step under the current deadline. It ends with what it had sent (`report`) when the time is up, also when
 * something in it hangs. A refusal with a reason of its own keeps that reason.
 */
export async function untilDeadline<T>(work: () => Promise<T>, report: () => DispatchReport): Promise<T> {
  if (!storage.getStore()) return await work();
  if (deadlinePassed()) throw deadlineError();
  let timer: NodeJS.Timeout | undefined;
  const running = work();
  running.catch(() => undefined);
  try {
    return await Promise.race([running, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(deadlineError(report())), timerMs(Math.max(0, timeLeft()) + GRACE_MS)); })]);
  } catch (error) {
    const ranOut = usedUp() && !(error instanceof WaymarkError && error.code !== 'TIMEOUT');
    throw ranOut && !(isDeadlineError(error) && (error as WaymarkError).data.dispatched !== 'none') ? deadlineError(report()) : error;
  } finally { clearTimeout(timer); }
}
