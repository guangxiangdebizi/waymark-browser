import { AsyncLocalStorage } from 'node:async_hooks';
import { callSignal } from '../../core/callSignal.js';
import { throwIfUserAborted } from '../../core/abortRegistry.js';
import type { HygieneSettings } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';

interface Waiter {
  bucket: string;
  timer: ReturnType<typeof setTimeout>;
  grant: () => void;
  fail: (error: Error) => void;
}

/**
 * Issue #19: Fair per-profile/per-session bounded admission gate for concurrent navigations (covering both cold tab
 * opens and reused-tab `navigateAction` / `read({ url })` bursts).
 *
 * - Re-entrancy safe via `AsyncLocalStorage`: nested calls (`read({url})` -> `navigateAction` -> `goto`) share one slot.
 * - Fair round-robin across caller/profile buckets so one noisy 30-tab worker cannot starve other profiles/sessions.
 * - Bounded queue capacity (`maxQueuedNavigations`) and wait budget (`navQueueTimeoutMs`), failing fast with typed
 *   `ENGINE_BUSY` and jittered `retryAfter` instead of cascading into 30 s renderer timeouts.
 * - A waiter whose caller has given up leaves the queue at once, so slots never serve clients that are gone.
 */
export class NavigationGate {
  /** The slot this call chain holds. Work it left running after giving the slot back must queue like anyone else. */
  private readonly held = new AsyncLocalStorage<{ open: boolean }>();
  private readonly buckets = new Map<string, Waiter[]>();
  private readonly bucketOrder: string[] = [];
  private active = 0;
  private queued = 0;

  constructor(private readonly settings: HygieneSettings) {}

  get inFlight(): number { return this.active; }
  get waiting(): number { return this.queued; }
  get limit(): number { return this.settings.maxConcurrentNavigations; }

  private jitteredRetryAfter(): number {
    const base = Math.max(100, this.settings.busyRetryAfterMs || 1500);
    return Math.round(base * (0.75 + Math.random() * 0.5));
  }

  async run<T>(bucketKey: string, work: () => Promise<T>): Promise<T> {
    throwIfUserAborted(callSignal());
    const max = this.settings.maxConcurrentNavigations;
    if (!(max > 0) || this.held.getStore()?.open) return await work();
    await this.acquire(bucketKey || 'default', max);
    const slot = { open: true };
    try {
      throwIfUserAborted(callSignal());
      return await this.held.run(slot, work);
    } finally {
      slot.open = false;
      this.release();
    }
  }

  private acquire(bucket: string, max: number): Promise<void> {
    if (this.active < max && this.queued === 0) {
      this.active++;
      return Promise.resolve();
    }
    const maxQueue = Math.max(0, this.settings.maxQueuedNavigations);
    if (this.queued >= maxQueue) {
      return Promise.reject(new WaymarkError('ENGINE_BUSY', 'Navigation queue is full; retry after backoff.', {
        retryAfter: this.jitteredRetryAfter(),
        reason: 'navigation_queue_full',
        intent: 'navigate',
        inFlightNavigations: this.active,
        queuedNavigations: this.queued,
        maxConcurrentNavigations: max,
      }));
    }
    const timeoutMs = Math.max(50, this.settings.navQueueTimeoutMs || 25000);
    const signal = callSignal();
    const gone = () => new WaymarkError('ENGINE_BUSY', 'The caller gave up while waiting for a navigation slot.', { reason: 'caller_gone', intent: 'navigate' });
    if (signal?.aborted) return Promise.reject(gone());
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => { this.removeWaiter(waiter); waiter.fail(gone()); };
      const settle = () => { clearTimeout(waiter.timer); signal?.removeEventListener('abort', onAbort); };
      signal?.addEventListener('abort', onAbort, { once: true });
      const waiter: Waiter = {
        bucket,
        timer: setTimeout(() => {
          this.removeWaiter(waiter);
          waiter.fail(new WaymarkError('ENGINE_BUSY', `Timed out after ${timeoutMs} ms waiting for a navigation slot.`, {
            retryAfter: this.jitteredRetryAfter(),
            reason: 'navigation_queue_timeout',
            intent: 'navigate',
            inFlightNavigations: this.active,
            queuedNavigations: this.queued,
            maxConcurrentNavigations: max,
          }));
        }, timeoutMs),
        grant: () => { settle(); resolve(); },
        fail: (err: Error) => { settle(); reject(err); },
      };
      waiter.timer.unref?.();
      let list = this.buckets.get(bucket);
      if (!list) {
        list = [];
        this.buckets.set(bucket, list);
        this.bucketOrder.push(bucket);
      }
      list.push(waiter);
      this.queued++;
    });
  }

  private removeWaiter(target: Waiter): void {
    const list = this.buckets.get(target.bucket);
    if (!list) return;
    const idx = list.indexOf(target);
    if (idx >= 0) {
      list.splice(idx, 1);
      this.queued = Math.max(0, this.queued - 1);
    }
    if (!list.length) {
      this.buckets.delete(target.bucket);
      const bIdx = this.bucketOrder.indexOf(target.bucket);
      if (bIdx >= 0) this.bucketOrder.splice(bIdx, 1);
    }
  }

  private release(): void {
    const max = this.settings.maxConcurrentNavigations;
    if (this.queued > 0 && (!(max > 0) || this.active <= max)) {
      const next = this.popNextFairWaiter();
      if (next) {
        next.grant();
        return;
      }
    }
    this.active = Math.max(0, this.active - 1);
  }

  private popNextFairWaiter(): Waiter | undefined {
    while (this.bucketOrder.length > 0) {
      const bucket = this.bucketOrder.shift()!;
      const list = this.buckets.get(bucket);
      if (!list || !list.length) {
        this.buckets.delete(bucket);
        continue;
      }
      const waiter = list.shift()!;
      this.queued = Math.max(0, this.queued - 1);
      if (list.length > 0) this.bucketOrder.push(bucket);
      else this.buckets.delete(bucket);
      return waiter;
    }
    return undefined;
  }

  /** Refuse every waiter at once: the machine slept, the connection broke, or Waymark is closing. */
  drainQueued(makeError: () => Error): number {
    let drained = 0;
    for (const list of this.buckets.values()) {
      for (const waiter of list) {
        drained++;
        waiter.fail(makeError());
      }
    }
    this.buckets.clear();
    this.bucketOrder.length = 0;
    this.queued = 0;
    return drained;
  }
}
