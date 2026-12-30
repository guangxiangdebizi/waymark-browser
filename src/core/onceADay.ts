const DAY_MS = 86_400_000;
/** A computer that slept over the time looks soon after it woke up. */
const LOOK_MS = 3_600_000;

/**
 * Work that is due once a day while Waymark runs; what is due at a start is done there. When the settings it goes by change,
 * its next time is a day later, so that a slip in them can be taken back before anything is gone.
 */
export class OnceADay {
  private next: number;
  private seen: string;
  private timer?: NodeJS.Timeout;

  constructor(private readonly of: () => unknown, private readonly work: () => Promise<unknown>, private readonly now = Date.now) {
    this.seen = JSON.stringify(of());
    this.next = now() + DAY_MS;
  }

  async look(): Promise<void> {
    const now = this.now(), of = JSON.stringify(this.of());
    if (of !== this.seen) { this.seen = of; this.next = now + DAY_MS; return; }
    // A time more than a day ahead was set by a clock that was wrong.
    if (now < this.next && this.next <= now + DAY_MS) return;
    this.next = now + DAY_MS;
    await this.work();
  }

  start(): this { this.timer ??= setInterval(() => { void this.look().catch(() => undefined); }, LOOK_MS).unref(); return this; }
  stop(): void { clearInterval(this.timer); }
}
