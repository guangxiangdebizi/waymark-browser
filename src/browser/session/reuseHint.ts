import { currentActor } from '../../audit/Actor.js';
import { hygieneSettings } from '../../core/options.js';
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

/**
 * A caller without a name that opens a connection for every call is another task each time, so none of them ever has a
 * third page (#414). It hears with the first one that the page stays, and how to go on in it or to have done with it.
 */
export function staysHint(s: RuntimeState, opened: number): string | undefined {
  const actor = currentActor();
  if (s.tabOwnership.get(opened)?.temporary !== undefined) {
    const { enabled, reconcileIntervalMs } = hygieneSettings(s.config);
    return enabled && reconcileIntervalMs > 0 ? undefined : `browser.hygiene is off, so tab ${opened} does not close by itself: close it when you are done.`;
  }
  if (!actor?.taskId || actor.transport !== 'mcp-http' || actor.isolation !== 'per-connection') return undefined;
  if ([...s.tabOwnership].some(([id, tab]) => id !== opened && tab.taskId === actor.taskId)) return undefined;
  return `Tab ${opened} stays open when this connection ends, and a call on another connection is another task. Go on in this tab with "page": ${opened}, and close it when you are done: tabs {"action": "close", "page": ${opened}}. One opened with "temporary": true closes by itself. With ?job=NAME in the address all your calls are one task.`;
}
