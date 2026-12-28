import { SESSION_COOKIE_MAX_AGE_DAYS, type CookieRecord, type SessionCookieFile } from '../Cookies.js';
import type { CookieRejection } from './verifyCookies.js';

/**
 * Cookies of a session snapshot that the browser refused at the last restore (#87), per profile. The next snapshot keeps
 * them, so a save right after a start does not overwrite the good copy with less. They are held for at most the
 * snapshot's own lifetime, counted from the snapshot they came from.
 */
const held = new Map<string, { since: number; cookies: CookieRecord[] }>();
const keyOf = (cookie: { name: string; domain?: string; path?: string }) => `${(cookie.domain ?? '').replace(/^\./, '')}|${cookie.path || '/'}|${cookie.name}`;

export function holdRefused(profile: string, file: SessionCookieFile, attempted: CookieRecord[], rejected: CookieRejection[]): void {
  if (!rejected.length) { held.delete(profile); return; }
  const refused = new Set(rejected.map(keyOf));
  held.set(profile, { since: file.heldSince ?? file.savedAt, cookies: attempted.filter(cookie => refused.has(keyOf(cookie))) });
}

/** The cookies a snapshot should hold: the live session cookies plus refused ones that nothing live has replaced. */
export function withHeld(profile: string, live: CookieRecord[], now = Date.now()): { cookies: CookieRecord[]; heldSince?: number } {
  const keep = held.get(profile);
  if (!keep || now - keep.since > SESSION_COOKIE_MAX_AGE_DAYS * 86400_000) { held.delete(profile); return { cookies: live }; }
  const present = new Set(live.map(keyOf)), extra = keep.cookies.filter(cookie => !present.has(keyOf(cookie)));
  return extra.length ? { cookies: [...live, ...extra], heldSince: keep.since } : { cookies: live };
}
