import { currentActor } from '../../audit/Actor.js';
import { tabLease } from '../hygiene/leases.js';
import type { RuntimeState } from './RuntimeState.js';

/** Said at the third loaded page of a task, and again each time their number has doubled. */
const FROM = 3;

/**
 * A short task that opens a tab per address leaves all of them behind (#209). The way to go on in one it already has is
 * told where it matters, with a page of its own that nothing holds. Opening a new tab stays what it is.
 */
export function reuseHint(s: RuntimeState, opened: number): string | undefined {
  const actor = currentActor(), taskId = actor?.taskId;
  if (!taskId || actor.transport === 'internal') return undefined;
  const own = [...s.tabOwnership].filter(([id, tab]) => tab.taskId === taskId && s.pages.has(id) && !s.lazyTabs.has(id)).map(([id]) => id);
  if (!Number.isInteger(Math.log2(own.length / FROM))) return undefined;
  const [free] = own.filter(id => id !== opened && !tabLease(s, id, { ownTask: taskId })).sort((a, b) => s.observedAt.idleMs(b) - s.observedAt.idleMs(a));
  return free === undefined ? undefined : `This task has ${own.length} open tabs. In one you are done with, go on to the next address: navigate {"page": ${free}, "url": "..."}. A new tab is for pages you need at the same time.`;
}
