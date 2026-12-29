import type { Actor } from '../../audit/Actor.js';
import { usage } from '../../errors.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { lastActivityOfTab } from './TabEvictor.js';
import { ownerOf, unnamed } from './tabOwners.js';

/** How many minutes without use a page stays whose caller called it temporary and named no number. */
export const TEMPORARY_MINUTES = 10;

/** Only whose tab it is knows that nobody needs it later. */
export function assertOwn(s: RuntimeState, id: number, actor: Actor | undefined): void {
  if (!actor?.taskId || s.tabOwnership.get(id)?.taskId !== actor.taskId) throw usage(`Tab ${id} is not of your task, so it cannot be called temporary. Nothing was opened. Leave temporary out, or open a tab of your own with newTab: true.`, { url: 'https://example.com', newTab: true, temporary: true });
}

/** A caller that opens a page for a moment says so (#414): that nobody needs it any more is nothing a lost connection tells. */
export function declareTemporary(s: RuntimeState, id: number, actor: Actor | undefined, given: boolean | number | undefined): void {
  if (given === undefined) return;
  assertOwn(s, id, actor);
  const tab = s.tabOwnership.get(id)!;
  delete tab.askAgainAt;
  if (given === false) delete tab.temporary; else tab.temporary = given === true ? TEMPORARY_MINUTES : given;
}

/** A person or another task works with the page now, and has not called it temporary. Calls without a name are one caller here, as they are for closing. */
export function usedByAnother(s: RuntimeState, id: number, actor: Actor | undefined): void {
  const tab = s.tabOwnership.get(id);
  if (tab?.temporary === undefined || !actor || actor.transport === 'internal' || actor.taskId === tab.taskId) return;
  const owner = ownerOf(s, id);
  if (!owner || !unnamed(s, owner, actor)) delete tab.temporary;
}

/** Nobody has used a temporary page for as long as it was to stay. Whether its task is over is another question. */
export function outlived(s: RuntimeState, id: number, now = Date.now()): boolean {
  const tab = s.pages.has(id) ? s.tabOwnership.get(id) : s.parked.get(id)?.ownership;
  return tab?.temporary !== undefined && now >= Math.max(tab.askAgainAt ?? 0, Math.max(tab.lastUsed, lastActivityOfTab(s, id)) + tab.temporary * 60_000);
}
