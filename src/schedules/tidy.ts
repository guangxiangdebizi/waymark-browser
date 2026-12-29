import { canonical } from '../core/plaza/recipe.js';
import type { HealthReport } from './health.js';
import { planSchema, type Job } from './plan.js';

export type TidyReason = 'finished' | 'paused' | 'duplicate' | 'failing';
export interface TidyCandidate { id: string; reason: TidyReason; twin?: string }
type Item = Job & { last?: { at: string; status: string; latestAt?: string } };
const DAY = 86_400_000;

/** Keep a second account, a different trigger, grants and the other end of a chain out of duplicate suggestions. */
const parts = Object.keys(planSchema.shape).filter(name => name !== 'name' && name !== 'enabled') as Array<keyof Job>;
const identity = (job: Job) => canonical(Object.fromEntries(parts.filter(name => job[name] !== undefined).map(name => [name, job[name]])));

/** Newest first. Suggestions only: nobody is selected and nothing is moved until a person chooses. */
export function tidyOf(items: readonly Item[], health: ReadonlyMap<string, HealthReport>, edited: (id: string) => number | undefined, now: number): TidyCandidate[] {
  const linked = new Set(items.flatMap(item => item.after ? [item.after.schedule] : []));
  const twins = new Map<string, string>(), reasons = new Map<string, TidyCandidate>();
  for (const item of [...items].reverse()) {
    const { id, last } = item, report = health.get(id);
    if (linked.has(id) || last?.status === 'running') continue;
    if (item.once && report?.state === 'finished') reasons.set(id, { id, reason: 'finished' });
    else if (!item.enabled && Math.max(edited(id) ?? Infinity, last ? Date.parse(last.latestAt ?? last.at) : 0) <= now - 30 * DAY) reasons.set(id, { id, reason: 'paused' });
    else if (report?.state === 'failing' && report.since && (report.evidence.times ?? 0) > 1 && Date.parse(report.since) <= now - 14 * DAY) reasons.set(id, { id, reason: 'failing' });
    else if (item.enabled) {
      const key = identity(item), twin = twins.get(key);
      if (twin) reasons.set(id, { id, reason: 'duplicate', twin });
      else twins.set(key, id);
    }
  }
  return [...reasons.values()].reverse();
}
