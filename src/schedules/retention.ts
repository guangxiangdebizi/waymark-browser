import type { ScheduleStore } from './store.js';

const DAY = 86_400_000;

/** What one look removed. */
export interface Cleared { runs: number; bytes: number; days: number }

/**
 * Lets go of the files of old runs: results too large for their record, and what modules wrote (runFiles.ts). The record
 * of the run stays, with the beginning of its result, and says that the rest was removed. Off until the owner sets
 * `schedules.resultRetentionDays`. The newest files of a schedule stay whatever their age (ScheduleStore.clearFiles).
 * With another `clearFiles` it does the same for whole runs and `schedules.runDays`.
 *
 * It looks once the scheduler trusts the clock, then once a day. A number changed in between counts from a day later, so that a slip
 * in the settings can be taken back before anything is gone.
 */
export class ResultRetention {
  private next = -Infinity;
  private seen: number;

  constructor(private readonly store: Pick<ScheduleStore, 'clearFiles'>, private readonly days: () => number, private readonly now: () => number, private readonly said: (cleared: Cleared) => void = () => undefined) {
    this.seen = days();
  }

  async look(goesOn = () => true): Promise<void> {
    const days = this.days(), now = this.now();
    if (days !== this.seen) { this.seen = days; this.next = now + DAY; }
    if (!(days > 0) || now < this.next) return;
    this.next = now + DAY;
    const cleared = { ...await this.store.clearFiles(now - days * DAY, days, now, goesOn), days };
    if (cleared.runs) this.said(cleared);
  }
}
