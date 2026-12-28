import { app } from 'electron';
import { cookieUrl, noteCookieRestore, restorable, type CookieRecord, type SessionCookieFile } from '../browser/Cookies.js';
import { holdRefused, withHeld } from '../browser/cookies/heldCookies.js';
import { verifyInjectedCookies } from '../browser/cookies/verifyCookies.js';
import { readSnapshot, writeSnapshot } from '../browser/sessionSnapshot.js';
import { secretsOf } from '../core/secrets/instance.js';
import { DEFAULT_PROFILE, profileDataDir } from '../profiles.js';
import type { AppConfig } from '../types.js';

// Session cookies (no expiry) live only in memory in Chromium, so a restart would log every site out. Like a normal
// browser's "continue where you left off", Waymark snapshots them on every change and restores them on startup.
// Persistent cookies are flushed to disk promptly as well, so a killed process loses nothing. Each profile keeps its
// own snapshot in its own folder; the default profile's stays where it always was. A snapshot signs its reader in, so it
// is sealed (#113); without a key store there is none, and session cookies end with the app.
const snapshotFolder = (config: AppConfig, profile: string) => profile === DEFAULT_PROFILE ? app.getPath('userData') : profileDataDir(config, profile);

export async function restoreSessionCookies(config: AppConfig, store: Electron.Cookies, profile: string): Promise<void> {
  let file: SessionCookieFile | undefined;
  // auth_status reports what happened here once (cookieRestore), so an agent knows whether sessions came back.
  try { file = readSnapshot(secretsOf(config), snapshotFolder(config, profile)); }
  catch (error) { console.error(`Waymark could not open the session cookies of ${profile}: ${error instanceof Error ? error.message : String(error)}`); }
  if (!file) { noteCookieRestore({ restored: 0, snapshot: 'none' }, undefined, profile); return; }
  const existing = new Set((await store.get({})).map(c => `${c.domain}|${c.path}|${c.name}`));
  const usable = restorable(file);
  const attempted: CookieRecord[] = [], errors = new Map<string, string>();
  for (const cookie of usable) {
    if (existing.has(`${cookie.domain}|${cookie.path ?? '/'}|${cookie.name}`)) continue;
    attempted.push(cookie);
    await store.set({
      url: cookieUrl(cookie), name: cookie.name, value: cookie.value, path: cookie.path ?? '/',
      domain: cookie.hostOnly ? undefined : cookie.domain, secure: cookie.secure, httpOnly: cookie.httpOnly,
      sameSite: (cookie.sameSite as 'unspecified' | 'no_restriction' | 'lax' | 'strict' | undefined) ?? 'lax'
    }).catch(() => { errors.set(`${cookie.domain.replace(/^\./, '')}|${cookie.path || '/'}|${cookie.name}`, 'refused by the browser'); });
  }
  // Read back what arrived (#87): Chromium drops some cookies without an error, and errors used to be swallowed here.
  const { applied, rejected } = verifyInjectedCookies(attempted, attempted.length ? (await store.get({})).map(c => ({ name: c.name, domain: c.domain ?? '', path: c.path })) : [], errors);
  holdRefused(profile, file, attempted, rejected);
  const stale = !usable.length && Array.isArray(file?.cookies) && file.cookies.length > 0;
  noteCookieRestore({ savedAt: typeof file?.savedAt === 'number' ? file.savedAt : undefined, restored: applied, snapshot: stale ? 'stale' : 'restored', ...(rejected.length ? { rejected } : {}) }, undefined, profile);
}

export function keepCookies(config: AppConfig, store: Electron.Cookies, profile: string): void {
  let timer: NodeJS.Timeout | undefined;
  let warned = false;
  const save = async (): Promise<void> => {
    timer = undefined;
    // Asked each time: the person may switch it on or off while the window is open (forgetSessions in engineCookies.ts).
    if (config.browser.persistSessionCookies === false) { await store.flushStore().catch(() => undefined); return; }
    const sessionCookies: CookieRecord[] = (await store.get({})).filter(c => c.session).map(c => ({
      name: c.name, value: c.value, domain: c.domain ?? '', path: c.path, secure: c.secure, httpOnly: c.httpOnly,
      sameSite: c.sameSite, hostOnly: c.hostOnly, session: true
    }));
    try { writeSnapshot(secretsOf(config), snapshotFolder(config, profile), { savedAt: Date.now(), ...withHeld(profile, sessionCookies) }); }
    catch (error) {
      if (!warned) console.error(`Waymark does not keep the session cookies of ${profile}: ${error instanceof Error ? error.message : String(error)}`);
      warned = true;
    }
    await store.flushStore().catch(() => undefined);
  };
  store.on('changed', () => { timer ??= setTimeout(() => { void save().catch(() => undefined); }, 1500); });
  app.on('before-quit', () => { if (timer) { clearTimeout(timer); void save().catch(() => undefined); } });
}
