import type { ContactPoint, ManualSample } from '../../core/manualInput.js';

// The contact starts immediately. Only subsequent samples need a jitter buffer.
// It grows when a packet or this computer is late: what follows moves back as a whole,
// so the pauses between samples stay the person's own and the drag goes on.
export const PLAYOUT_MS = 80;
const HOLD_MS = 650;

export class LiveContact {
  readonly abort = new AbortController();
  private readonly start = performance.now();
  private pressedAt?: number;
  private lastPacket = this.start;
  private chunk = 0;
  private first?: ContactPoint;
  private last?: ContactPoint;
  private readonly pending: ContactPoint[] = [];
  private wake?: () => void;
  private readonly timer: NodeJS.Timeout;
  delivered = 0;

  constructor(readonly id: string, private readonly current: () => boolean, private delay = PLAYOUT_MS) {
    this.timer = setInterval(() => {
      const now = performance.now();
      if (now - this.lastPacket > HOLD_MS || now - this.start > 16000 || !this.valid()) this.stop();
    }, 50);
    this.abort.signal.addEventListener('abort', () => this.wake?.(), {once:true});
  }

  valid() {
    try { return !this.abort.signal.aborted && this.current(); }
    catch { return false; }
  }

  stop() {
    clearInterval(this.timer);
    this.abort.abort();
  }

  // Session setup and waiting for the tab lane precede the replay clock.
  press() {
    if (!this.valid() || performance.now() - this.start > HOLD_MS) throw new Error('Contact expired');
    this.pressedAt = performance.now();
  }

  due(s: ContactPoint) { return (this.pressedAt ?? this.start) + s.t - this.first!.t + this.delay; }

  /** The sample is due and it is `now`: everything after it waits as much longer. Beyond the time a hold may last, the drag is over. */
  slip(s: ContactPoint, now: number) {
    this.delay += Math.max(0, now - this.due(s));
    return this.delay <= PLAYOUT_MS + HOLD_MS;
  }

  accept(chunk: number, samples: ManualSample[]): 'open' | 'end' | 'error' {
    const now = performance.now();
    if (!this.valid() || chunk !== this.chunk++ || this.last?.type === 'pointerup' ||
        now - this.lastPacket > HOLD_MS || (!chunk && !samples.length)) return 'error';
    const received: ContactPoint[] = [];
    for (const [i,s] of samples.entries()) {
      if (!('pointerId' in s) || s.seq !== (this.last?.seq ?? -1) + 1 || s.seq >= 4096 ||
          s.buttons !== Number(s.type !== 'pointerup')) return 'error';
      if (!this.first) {
        if (s.type !== 'pointerdown') return 'error';
        this.first = s;
      } else if (s.type === 'pointerdown' || (s.type === 'pointerup' && i !== samples.length - 1) ||
          s.pointerId !== this.first.pointerId || s.pointerType !== this.first.pointerType ||
          s.t < this.last!.t || s.t - this.first.t > 15000 ||
          this.due(s) > now + this.delay + HOLD_MS || (this.pressedAt !== undefined && !this.slip(s, now))) return 'error';
      this.last = s;
      received.push(s);
    }
    this.lastPacket = now;
    this.pending.push(...received);
    this.wake?.();
    return this.last?.type === 'pointerup' ? 'end' : 'open';
  }

  async next() {
    while (!this.pending.length && this.valid()) {
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
    if (!this.valid()) throw new Error('Contact interrupted');
    return this.pending.shift()!;
  }
}

export async function waitUntil(due: number, signal: AbortSignal) {
  let remaining: number;
  while ((remaining = due - performance.now()) > 0) {
    signal.throwIfAborted();
    await new Promise<void>(resolve => {
      if (remaining > 4) setTimeout(resolve, Math.min(25, remaining - 3));
      else setImmediate(resolve);
    });
  }
}
