import type { Job } from './plan.js';
import type { ScheduleStore } from './store.js';

const DAY = 86_400_000;

/**
 * Puts schedules that ran once into the trash when they have been over for `schedules.finishedDays`, so that the list
 * keeps to those that still do something. From the trash they come back like any other, and then nobody clears them away
 * for as long again. It looks soon after Waymark has started and then once a day; a number changed in between counts from
 * a day later, like that of the results (retention.ts).
 */
export class FinishedSchedules {
  private next = -Infinity;
  private seen: number;

  constructor(private readonly store: Pick<ScheduleStore, 'over' | 'trash'>, private readonly days: () => number, private readonly now: () => number, private readonly said: (job: Job, days: number) => void = () => undefined) {
    this.seen = days();
  }

  look(): void {
    const days = this.days(), now = this.now();
    if (days !== this.seen) { this.seen = days; this.next = now + DAY; }
    if (!(days > 0) || now < this.next && this.next <= now + DAY) return;
    for (const job of this.store.over(now - days * DAY)) { this.store.trash(job.id, now); this.said(job, days); }
    // Only once it is done: the store may have been busy, and then the next look goes on.
    this.next = now + DAY;
  }
}
