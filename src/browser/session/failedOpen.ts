import { currentActor } from '../../audit/Actor.js';
import { WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { STAYS_OPEN, staysOpenHint } from '../runtimeHelpers.js';
import type { RuntimeState } from './RuntimeState.js';

/** Which tabs a caller's words ("current", "opened") and the window pointed at before a call opened another. */
export interface TabBinding { focus?: number; opened?: number; active: number }

export function bindingOf(s: RuntimeState): TabBinding {
  const key = s.keyOf(currentActor());
  return { focus: key ? s.focus.get(key) : undefined, opened: key ? s.lastOpened.get(key) : undefined, active: s.activePage };
}

function restoreBinding(s: RuntimeState, gone: number, before: TabBinding): void {
  const key = s.keyOf(currentActor());
  const back = (map: Map<string, number>, id: number | undefined) => {
    if (!key || map.get(key) !== gone) return;
    if (id !== undefined && (s.alive(id) || s.parked.has(id))) map.set(key, id); else map.delete(key);
  };
  back(s.focus, before.focus);
  back(s.lastOpened, before.opened);
}

/** Marks a tab whose address did not load, so that lists and tabs close filter {error: true} can tell. */
export function markFailedOpen(s: RuntimeState, id: number): void {
  const entry = s.tabOwnership.get(id);
  if (entry) { entry.error = 'NAVIGATION_FAILED'; s.onTaskTabChange?.(id, 'updated'); }
}

/**
 * The one policy for a tab whose first address did not load, whatever opened it (tabs new, navigate, read with url).
 * A task gets its tabs back as they were: the tab closes and "current" is the tab it was before. The tab stays
 * when the call asks for that with keepOnError, when there is no task to keep count of it, or when a person has it.
 * Only for a tab this call created: one that was there before is never closed here.
 */
export async function settleFailedOpen(s: RuntimeState, id: number, before: TabBinding, keepOnError: boolean | undefined,
  close: (id: number, shouldClose: () => boolean) => Promise<{ closed: number }>): Promise<boolean> {
  const actor = currentActor();
  const ours = () => !keepOnError && Boolean(actor?.taskId) && s.alive(id) && s.tabOwnership.get(id)?.taskId === actor!.taskId
    && !s.tabOwnership.get(id)!.touched && !s.tabTakeovers.has(id) && !s.humanHelp?.pending(id);
  if (!ours()) return false;
  const shown = s.activePage === id;
  // A tab that will not close is still there: the caller hears about the address, and that the tab is open.
  if (!(await close(id, ours).catch(() => ({ closed: 0 }))).closed) return false;
  restoreBinding(s, id, before);
  if (shown && s.alive(before.active)) s.activePage = before.active;
  return true;
}

/** The error of a failed open, for a tab that is closed: the same code, page id, network details and, where it is known, reason. */
export function closedOpenError(failure: WaymarkError, page: number, profile: string): WaymarkError {
  const { hint } = failure.data, why = typeof hint === 'string' && hint !== staysOpenHint(page) ? `${hint} ` : '';
  return new WaymarkError(failure.code, failure.message.replace(STAYS_OPEN, ''), {
    ...failure.data, page, closed: true, ...(profile !== DEFAULT_PROFILE ? { profile } : {}),
    hint: `${why}The tab opened for this address is closed. ${why ? 'Pass' : 'Try again, or pass'} keepOnError: true to keep the tab on the browser's error page.`
  });
}
