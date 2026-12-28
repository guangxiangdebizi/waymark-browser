import type { BrowserContext } from 'playwright-core';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { RuntimeState } from './RuntimeState.js';

/**
 * The browser context a profile already runs in, or undefined: never launches one (#62). Read-only views (the profiles
 * listing's egress probe) use it so that asking about an idle profile costs no browser process and no profile folder.
 */
export function openContextOf(s: RuntimeState, profile: string): BrowserContext | undefined {
  const external = s.externalEngines.contextIfOpen(profile);
  if (external) return external;
  for (const [id, page] of s.pages) {
    if (!page.isClosed() && (s.pageProfiles.get(id) ?? DEFAULT_PROFILE) === profile) return page.context();
  }
  return profile === DEFAULT_PROFILE ? s.context : undefined;
}
