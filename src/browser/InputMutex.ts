/**
 * A FIFO async mutex that serializes physical input (#5). Pages that share one OS keyboard, window focus or clipboard
 * cannot be acted on at once: two act(kind="fill") would interleave their keystrokes ("dcahc hOobbeerrllieiess05").
 * Every physical-input act runs inside runExclusive of the lane or lanes InputLanes gives it, so input that would collide
 * waits its turn; read-only operations (snapshot, read, grep, diff, auth_status, cookies export) never take a lock.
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
      const onAbort = () => fail(new Error('input mutex wait aborted'));
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (options.signal?.aborted) return reject(new Error('input mutex wait aborted'));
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

/** Acts that go through the clipboard: copy and paste, and the keys for them (Ctrl+C, Ctrl+X, Ctrl+V, Shift+Insert ...). */
export function usesClipboard(act: { kind: string; key?: string }): boolean {
  if (act.kind !== 'press') return act.kind === 'copy' || act.kind === 'paste';
  const keys = (act.key ?? '').toLowerCase().split('+'), key = keys.pop()!.replace(/^key(?=.$)/, '');
  const held = (name: RegExp) => keys.some(item => name.test(item));
  return held(/^(control|meta)/) && /^([cvx]|insert)$/.test(key) || held(/^shift/) && /^(insert|delete)$/.test(key);
}

/**
 * Which input lock an act takes. A desktop shell tab receives CDP input on its own target, never through the OS keyboard or
 * window focus (#21 keeps agent tabs from taking focus), so it gets its own lane and 30 tabs type at once. Anything that
 * goes through shared OS state (window focus for external engines and server pages, the clipboard) also takes the shared
 * lane. The tab lane is always taken before the shared one, so two lanes never wait on each other in a cycle.
 */
export class InputLanes {
  readonly shared = new InputMutex();
  private readonly tabs = new Map<number, InputMutex>();

  async run<T>(pageId: number, lane: { ownTab: boolean; shared: boolean }, fn: () => Promise<T>, options: RunExclusiveOptions = {}): Promise<T> {
    const inShared = () => lane.shared ? this.shared.runExclusive(fn, options) : fn();
    if (!lane.ownTab) return await this.shared.runExclusive(fn, options);
    let mutex = this.tabs.get(pageId);
    if (!mutex) { mutex = new InputMutex(); this.tabs.set(pageId, mutex); }
    try { return await mutex.runExclusive(inShared, options); }
    finally { if (!mutex.isHeld && !mutex.waiting && this.tabs.get(pageId) === mutex) this.tabs.delete(pageId); }
  }
}
