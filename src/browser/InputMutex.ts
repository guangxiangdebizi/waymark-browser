import { WaymarkError } from '../errors.js';

/**
 * A FIFO async mutex that serializes physical input (#5). Pages that share one window focus or clipboard cannot be acted
 * on at once: two act(kind="fill") would interleave their keystrokes ("dcahc hOobbeerrllieiess05"). Every physical-input
 * act runs inside runExclusive of the lanes InputLanes takes for it, so input that would collide waits its turn; read-only
 * operations (snapshot, read, grep, diff, auth_status, cookies export) never take a lock.
 *
 * Grants are strictly first-come-first-served. runExclusive always releases, even when the body throws. A waiter can be
 * given an AbortSignal and/or an acquire timeout: either rejects the wait (never a held lock) and drops it from the queue
 * without disturbing the others.
 */
export interface RunExclusiveOptions {
  /** Abort while still waiting for the lock: the wait rejects and leaves the queue. Does nothing once the lock is held. */
  signal?: AbortSignal;
  /** Reject the wait if the lock is not acquired within this many ms (bounds waiting only, never how long it is held). */
  acquireTimeoutMs?: number;
}

export class InputMutex {
  private held = false;
  private readonly waiters: Array<() => void> = [];

  /** Whether the lock is currently held. */
  get isHeld(): boolean { return this.held; }
  /** How many callers are queued behind the holder. */
  get waiting(): number { return this.waiters.length; }

  /** Run `fn` with exclusive physical-input access; the lock is always released, including when `fn` rejects. */
  async runExclusive<T>(fn: () => Promise<T>, options: RunExclusiveOptions = {}): Promise<T> {
    const release = await this.acquire(options);
    try { return await fn(); }
    finally { release(); }
  }

  private acquire(options: RunExclusiveOptions): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const next = this.waiters.shift();
        if (next) next(); else this.held = false; // hand the lock straight to the next waiter, FIFO
      };
      let settled = false;
      const cleanup = () => { if (timer) clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); };
      const grant = () => {
        if (settled) { const next = this.waiters.shift(); if (next) next(); else this.held = false; return; } // aborted first: pass it on
        settled = true; cleanup(); resolve(release);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true; cleanup();
        const at = this.waiters.indexOf(grant);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(error);
      };
      const aborted = () => options.signal?.reason instanceof WaymarkError ? options.signal.reason : new Error('input mutex wait aborted');
      const onAbort = () => fail(aborted());
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (options.signal?.aborted) return reject(aborted());
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.acquireTimeoutMs && options.acquireTimeoutMs > 0) {
        timer = setTimeout(() => fail(new Error(`input mutex not acquired within ${options.acquireTimeoutMs} ms`)), options.acquireTimeoutMs);
        timer.unref?.();
      }
      if (this.held) this.waiters.push(grant);
      else { this.held = true; grant(); }
    });
  }
}

/** What acts on different tabs can still get in each other's way over, in the order it is taken. */
const SHARED_LANES = ['focus', 'clipboard'] as const;
export type SharedLane = typeof SHARED_LANES[number];
export type Lane = 'tab' | SharedLane;

/** What an act needs besides its own tab. It does not say with what the act is done: pointer, keys and touch ask alike. */
export interface InputNeeds {
  /** The clipboard of the operating system. */
  clipboard?: boolean;
  /** The one real window focus. Asked once the act has its tab, because the answer can change while it waits for that. */
  focus?: () => Promise<boolean>;
}

/** How an act got its turn: the lanes it held, and how long it waited for each that somebody else had. */
export interface InputTurn { lanes: Lane[]; waitedMs: Partial<Record<Lane, number>> }
export const newTurn = (): InputTurn => ({ lanes: [], waitedMs: {} });

/** `acquireTimeoutMs` bounds each wait on its own. `turn` is filled in as the act goes, also for one that gives up. */
export interface LaneOptions extends RunExclusiveOptions { turn?: InputTurn }

/**
 * One lock per thing that is really shared (#182). Input reaches a tab over DevTools on its own target, so tabs work at
 * once and only acts on the same tab wait for each other. An act that needs the window focus or the system clipboard also
 * takes that lane, and acts that need neither do not notice.
 *
 * The order is fixed, tab, focus, clipboard, so lanes never wait on each other in a cycle. The clipboard comes last because
 * it is held for one short act: whoever queues for the focus, where others type for seconds, must not keep it meanwhile.
 */
export class InputLanes {
  private readonly shared: Record<SharedLane, InputMutex> = { focus: new InputMutex(), clipboard: new InputMutex() };
  private readonly tabs = new Map<number, InputMutex>();

  async run<T>(pageId: number, needs: InputNeeds, fn: () => Promise<T>, options: LaneOptions = {}): Promise<T> {
    const turn = options.turn ?? newTurn();
    let tab = this.tabs.get(pageId);
    if (!tab) { tab = new InputMutex(); this.tabs.set(pageId, tab); }
    try {
      return await take('tab', tab, async () => {
        const wanted: Record<SharedLane, boolean> = { focus: await needs.focus?.() ?? false, clipboard: needs.clipboard ?? false };
        const inside = SHARED_LANES.filter(lane => wanted[lane])
          .reduceRight<() => Promise<T>>((next, lane) => () => take(lane, this.shared[lane], next, turn, options), fn);
        return await inside();
      }, turn, options);
    } finally { if (!tab.isHeld && !tab.waiting && this.tabs.get(pageId) === tab) this.tabs.delete(pageId); }
  }
}

/** Run `next` holding one lane, and note the wait when somebody else had it, also if that wait ended in an abort. */
async function take<T>(lane: Lane, mutex: InputMutex, next: () => Promise<T>, turn: InputTurn, options: RunExclusiveOptions): Promise<T> {
  const queued = mutex.isHeld, asked = performance.now();
  let granted = false;
  const noteWait = () => { const ms = Math.round(performance.now() - asked); if (queued && ms) turn.waitedMs[lane] = ms; };
  try {
    return await mutex.runExclusive(() => { granted = true; noteWait(); turn.lanes.push(lane); return next(); }, options);
  } finally { if (!granted) noteWait(); }
}
