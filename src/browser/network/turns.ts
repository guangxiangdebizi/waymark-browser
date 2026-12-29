import { host as computer } from '../../platform.js';

/**
 * When each source of nodes is read again (#322). One that was read is due after the interval of the settings. One that
 * could not be read is tried again soon, and each time later, up to that interval: a hiccup costs a minute, a site that is
 * gone is not asked every minute for ever, and neither has a say in when the others are read.
 */
export class Turns {
  private readonly past = new Map<string, { at: number; failures: number }>();
  private readonly going = new Map<string, Promise<boolean>>();

  constructor(private readonly soonMs: number) {}

  /** What is being read already is nobody's turn. */
  due(source: string, intervalMs: number): boolean {
    const past = this.past.get(source);
    if (this.going.has(source)) return false;
    return !past || computer.uptimeMs() - past.at >= (past.failures ? Math.min(intervalMs, this.soonMs * 2 ** (past.failures - 1)) : intervalMs);
  }

  /** Reads a source; `read` says whether it could. One that is being read is not read twice, and whoever asks waits for the same. */
  take(source: string, read: () => Promise<boolean>): Promise<boolean> {
    const going = this.going.get(source);
    if (going) return going;
    const reading = read().then(good => {
      this.past.set(source, { at: computer.uptimeMs(), failures: good ? 0 : (this.past.get(source)?.failures ?? 0) + 1 });
      return good;
    }).finally(() => { this.going.delete(source); });
    this.going.set(source, reading);
    return reading;
  }

  /** Somebody wants all of them read now. */
  reset(): void { this.past.clear(); }

  keep(sources: string[]): void {
    const known = new Set(sources);
    for (const source of [...this.past.keys()]) if (!known.has(source)) this.past.delete(source);
  }
}
