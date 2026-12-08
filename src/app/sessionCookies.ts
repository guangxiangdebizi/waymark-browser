import { app } from 'electron';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cookieUrl, noteCookieRestore, restorable, type CookieRecord, type SessionCookieFile } from '../browser/Cookies.js';
import { DEFAULT_PROFILE, profileDir } from '../profiles.js';
import type { AppConfig } from '../types.js';

// Session cookies (no expiry) live only in memory in Chromium, so a restart would log every site out. Like a normal
// browser's "continue where you left off", Waymark snapshots them on every change and restores them on startup.
// Persistent cookies are flushed to disk promptly as well, so a killed process loses nothing. Each profile keeps its
// own snapshot in its own folder; the default profile's stays where it always was.
const SESSION_COOKIE_NAME = 'waymark-session-cookies.json';
const sessionCookieFile = (config: AppConfig, profile: string) => join(profile === DEFAULT_PROFILE ? app.getPath('userData') : profileDir(config, profile, app.getPath('userData')), SESSION_COOKIE_NAME);

export async function restoreSessionCookies(config: AppConfig, store: Electron.Cookies, profile: string): Promise<void> {
  let file: SessionCookieFile | undefined;
  // auth_status reports what happened here once (cookieRestore), so an agent knows whether sessions came back.
  try { file = JSON.parse(readFileSync(sessionCookieFile(config, profile), 'utf8')) as SessionCookieFile; } catch { noteCookieRestore({ restored: 0, snapshot: 'none' }, undefined, profile); return; }
  const existing = new Set((await store.get({})).map(c => `${c.domain}|${c.path}|${c.name}`));
  const usable = restorable(file);
  let restored = 0;
  for (const cookie of usable) {
    if (existing.has(`${cookie.domain}|${cookie.path ?? '/'}|${cookie.name}`)) continue;
    await store.set({
      url: cookieUrl(cookie), name: cookie.name, value: cookie.value, path: cookie.path ?? '/',
      domain: cookie.hostOnly ? undefined : cookie.domain, secure: cookie.secure, httpOnly: cookie.httpOnly,
      sameSite: (cookie.sameSite as 'unspecified' | 'no_restriction' | 'lax' | 'strict' | undefined) ?? 'lax'
    }).then(() => { restored++; }, () => undefined);
  }
  const stale = !usable.length && Array.isArray(file?.cookies) && file.cookies.length > 0;
  noteCookieRestore({ savedAt: typeof file?.savedAt === 'number' ? file.savedAt : undefined, restored, snapshot: stale ? 'stale' : 'restored' }, undefined, profile);
}

export function keepCookies(config: AppConfig, store: Electron.Cookies, profile: string): void {
  let timer: NodeJS.Timeout | undefined;
  const save = async (): Promise<void> => {
    timer = undefined;
    const sessionCookies: CookieRecord[] = (await store.get({})).filter(c => c.session).map(c => ({
      name: c.name, value: c.value, domain: c.domain ?? '', path: c.path, secure: c.secure, httpOnly: c.httpOnly,
      sameSite: c.sameSite, hostOnly: c.hostOnly, session: true
    }));
    const target = sessionCookieFile(config, profile);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(`${target}.tmp`, JSON.stringify({ savedAt: Date.now(), cookies: sessionCookies } satisfies SessionCookieFile));
    renameSync(`${target}.tmp`, target);
    await store.flushStore().catch(() => undefined);
  };
  store.on('changed', () => { timer ??= setTimeout(() => { void save().catch(() => undefined); }, 1500); });
  app.on('before-quit', () => { if (timer) { clearTimeout(timer); void save().catch(() => undefined); } });
}
