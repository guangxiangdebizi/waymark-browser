import type { Plan } from './plan.js';

/**
 * How a plan lies in the store. Releases up to 0.41 read a time of day or an interval of hours or days out of every plan,
 * and would run one that has neither each day at midnight. So a plan with a newer kind of time has that under `when`, and
 * in the place they read what comes nearest to it for them: a time that is once comes back after ten years, 30 minutes
 * are an hour, and what waits for another schedule or for files has its time in the year 2999 and runs when somebody
 * starts it. Event deadlines live with the payload in causes, never in the old clock queue. That is why the form of
 * the store is still the first one (core/state/registry.ts).
 */
type Interval = NonNullable<Plan['interval']>;
const TEN_YEARS = { unit: 'days', every: 3650 } as const, NEVER = '2999-01-01T00:00:00.000Z';

function asBefore({ interval, once, after, arrives }: Plan): Interval | undefined {
  if (once !== undefined) return { ...TEN_YEARS, anchor: once };
  if (after || arrives) return { ...TEN_YEARS, anchor: NEVER };
  return interval?.unit === 'minutes' ? { unit: 'hours', every: Math.max(1, Math.round(interval.every / 60)), anchor: interval.anchor } : undefined;
}

export function written(plan: Plan): string {
  const nearest = asBefore(plan);
  if (!nearest) return JSON.stringify(plan);
  const { interval, once, after, arrives, ...rest } = plan;
  return JSON.stringify({ ...rest, interval: nearest, when: once !== undefined ? { once } : after ? { after } : arrives ? { arrives } : { interval } });
}

export function readPlan(text: string): Plan {
  const { when, ...plan } = JSON.parse(text) as Plan & { when?: Partial<Plan> };
  if (!when) return plan;
  const { interval: _nearest, ...rest } = plan;
  return { ...rest, ...when };
}
