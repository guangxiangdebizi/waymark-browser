import { callSignal } from '../../core/callSignal.js';
import { WaymarkError } from '../../errors.js';

interface LaunchWaiter {
  grant: () => void;
  fail: (error: Error) => void;
}

/**
 * Bounded FIFO concurrency gate for cold OS browser spawns (#43). Staggers process startup without
 * stealing NavigationGate execution slots or applying pre-slot queue time against post-slot CDP boot deadlines.
 */
export class LaunchGate {
  private readonly queue: LaunchWaiter[] = [];
  private active = 0;

  constructor(private readonly maxConcurrency: () => number) {}

  get inFlight(): number { return this.active; }
  get waiting(): number { return this.queue.length; }

  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await work();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    const signal = callSignal();
    const gone = () => new WaymarkError('ENGINE_BUSY', 'Caller disconnected while waiting for a browser launch slot.', {
      reason: 'caller_gone',
      intent: 'open'
    });
    if (signal?.aborted) return Promise.reject(gone());
    const max = Math.max(1, this.maxConcurrency());
    if (this.active < max && this.queue.length === 0) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        cleanup();
        reject(gone());
      };
      const waiter: LaunchWaiter = {
        grant: () => { cleanup(); resolve(); },
        fail: err => { cleanup(); reject(err); }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const max = Math.max(1, this.maxConcurrency());
    while (this.active < max && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.active++;
      next.grant();
    }
  }
}
