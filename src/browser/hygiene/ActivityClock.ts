/**
 * When each tab was last used, as a wall-clock time (what `set` is given, for display and ordering) and on a monotonic
 * clock: how long a tab has been idle must not change when the computer's clock is set (#100).
 */
export class ActivityClock extends Map<number, number> {
  private readonly ticks = new Map<number, number>();
  constructor(private readonly now: () => number = () => performance.now()) { super(); }

  override set(id: number, at: number): this { this.ticks.set(id, this.now()); return super.set(id, at); }
  override delete(id: number): boolean { this.ticks.delete(id); return super.delete(id); }
  override clear(): void { this.ticks.clear(); super.clear(); }

  /** Milliseconds since the last use. A tab never seen before counts as used now: nobody knows how old it is. */
  idleMs(id: number): number {
    const at = this.ticks.get(id);
    if (at !== undefined) return this.now() - at;
    this.ticks.set(id, this.now());
    return 0;
  }
}
