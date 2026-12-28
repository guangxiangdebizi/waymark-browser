import { accessDenied, currentPrincipal, profileVisible, restrictedPrincipal } from '../../core/auth/access.js';
import { DEFAULT_PROFILE, profileNames } from '../../profiles.js';
import { isCockpitUrl } from './cockpitGuard.js';
import type { RuntimeState } from './RuntimeState.js';

/**
 * Whether the current caller may use a tab (#112): checked where a page reference becomes a page, so every tool, route
 * and engine shard that names a tab passes here. A tab whose profile cannot be told is nobody's to guess.
 */
type PageState = Pick<RuntimeState, 'pageProfiles' | 'parked' | 'lazyTabs' | 'pages' | 'tombstones' | 'driver' | 'config' | 'profileOf'>;

/** The profile a tab is known to be in; undefined where only the fallback of profileOf would answer. */
async function knownProfile(s: PageState, id: number): Promise<string | undefined> {
  const known = s.pageProfiles.get(id) ?? s.parked.get(id)?.profile;
  if (known) return known;
  // Without a second profile, or in a browser of our own, a tab without a mark is in the default one.
  const plain = !s.driver || profileNames(s.config).length === 1 ? DEFAULT_PROFILE : undefined;
  const closed = s.tombstones.get(id);
  if (closed) return closed.profile ?? plain;
  // profileOf falls back to the default profile, and notes only what it learned.
  await s.profileOf(id);
  return s.pageProfiles.get(id) ?? plain;
}

/** Whether a tab is in a profile the current caller may use; a tab whose profile cannot be told is not. */
export async function pageVisible(s: PageState, id: number): Promise<boolean> {
  return !restrictedPrincipal() || profileVisible(await knownProfile(s, id));
}

export async function assertPageAccess(s: PageState, id: number): Promise<void> {
  const principal = currentPrincipal();
  if (!principal || principal.scopes.includes('admin')) return;
  const url = s.lazyTabs.get(id)?.url ?? s.parked.get(id)?.url ?? s.pages.get(id)?.url() ?? '';
  // The console shows every profile, whichever one its tab is in.
  if (isCockpitUrl(s.config, url)) throw accessDenied('This tab shows Waymark\'s own console, which needs the "admin" scope.', { scope: 'admin' }, { page: id });
  if (!await pageVisible(s, id)) throw accessDenied(`Tab ${id} is not in a profile this token may use.`, {}, { page: id });
}

/** A list of tabs, without those of other profiles. An unmarked entry is in the default profile. */
export function visibleTabs<T extends { profile?: string }>(tabs: T[]): T[] {
  return restrictedPrincipal() ? tabs.filter(tab => profileVisible(tab.profile ?? DEFAULT_PROFILE)) : tabs;
}

/** The same for tab ids, as error messages and candidate lists name them. */
export const visibleIds = (s: Pick<RuntimeState, 'pageProfiles'>, ids: number[]): number[] =>
  restrictedPrincipal() ? ids.filter(id => profileVisible(s.pageProfiles.get(id) ?? DEFAULT_PROFILE)) : ids;
