/** After a count, and after one that failed, there is no new one for this long: asking again and again has to end. */
const FRESH_MS = 5_000;

export interface Counted<T> { found?: T; /** When `found` was true. */ countedAt?: string; /** A newer count is on its way. */ counting: boolean; /** Why the last one failed. */ problem?: string }

/**
 * Numbers that take long to count (#262). Whoever asks gets the last ones at once, with their time, and a newer count
 * starts; asking again gives that. Nobody waits for a count, and there is never more than one.
 */
export class LastCount<T> {
  private problem?: string;
  private running?: Promise<void>;
  private last?: { found: T; at: number };
  private tried: number;

  constructor(private readonly count: () => Promise<T>, known?: { found: T; at: number }) { this.last = known; this.tried = known?.at ?? -Infinity; }

  ask(now = Date.now()): Counted<T> {
    if (now - this.tried > FRESH_MS) void this.renew();
    const { last, problem } = this;
    return { ...(last ? { found: last.found, countedAt: new Date(last.at).toISOString() } : {}), counting: this.running !== undefined, ...(problem ? { problem } : {}) };
  }

  /** Numbers from after this call, for whoever changed what is counted. */
  async now(): Promise<T> {
    await this.running;
    await this.renew();
    if (this.problem !== undefined) throw new Error(this.problem);
    return this.last!.found;
  }

  private renew(): Promise<void> {
    const attempt = async () => {
      try { this.last = { found: await this.count(), at: Date.now() }; this.problem = undefined; }
      catch (error) { this.problem = error instanceof Error ? error.message : String(error); }
      this.tried = Date.now();
    };
    return this.running ??= attempt().finally(() => { this.running = undefined; });
  }
}
