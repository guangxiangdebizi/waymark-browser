import { setImmediate as breathe } from 'node:timers/promises';
import { HEALTH_HISTORY_RUNS } from '../core/scheduleOptions.js';
import { healthOf, type HealthReport, type RunFacts } from './health.js';
import type { Plan } from './plan.js';
import type { Reader } from './said.js';

/** A plan as the list has it: what is worked out for it holds until one of these changes. */
interface Listed { id: string; revision: string; last?: { at: string; status: string; latestAt?: unknown } }
/** After so long the others get their turn: the store is read where the browser and the pages are served. */
const TURN_MS = 20;

/** The health of all schedules. The list is asked for every few seconds and a schedule runs now and then, so each is looked at once after its run. */
export class HealthBook {
  private known = new Map<string, { stamp: string; health: HealthReport }>();
  constructor(private readonly factsOf: (id: string, runs: number) => RunFacts[], private readonly now: () => number, private readonly limit: () => number = () => HEALTH_HISTORY_RUNS) {}

  of(plan: Plan & Listed, reader: Reader): HealthReport {
    const now = this.now(), { id, revision, last } = plan, { locale, zone } = reader;
    const limit = this.limit();
    const stamp = JSON.stringify([limit, revision, last?.at, last?.status, last?.latestAt, locale, zone, reader.profile?.(plan.profile ?? 'default'), Math.floor(now / 3_600_000)]);
    const before = this.known.get(id);
    if (before?.stamp === stamp) return before.health;
    // With comparisons off only the explicit status matters, not an inferred trend.
    const health = healthOf(plan, last ? this.factsOf(id, limit || 1) : [], now, reader);
    this.known.set(id, { stamp, health });
    return health;
  }

  async all<T extends Plan & Listed>(plans: readonly T[], readerOf: (plan: T) => Reader): Promise<Map<string, HealthReport>> {
    const healths = new Map<string, HealthReport>();
    let since = performance.now();
    for (const plan of plans) {
      healths.set(plan.id, this.of(plan, readerOf(plan)));
      if (performance.now() - since > TURN_MS) { await breathe(); since = performance.now(); }
    }
    this.known = new Map([...this.known].filter(([id]) => healths.has(id)));
    return healths;
  }
}
