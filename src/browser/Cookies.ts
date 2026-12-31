// Cookie portability: normalize cookies between CDP / Playwright / Electron shapes, read them from another
// Chromium over its DevTools endpoint, and keep session cookies across restarts the way a normal browser does.
import { isIP } from 'node:net';
import { isPrivateAddress, isPrivateName } from '../core/privateAddress.js';
import { WaymarkError } from '../errors.js';

/** Common subset of a CDP Network.Cookie, a Playwright cookie and an Electron cookie. */
export interface CookieRecord {
  name: string;
  value: string;
  domain: string;
  path?: string;
  /** Seconds since the epoch; -1, 0 or missing means a session cookie. */
  expires?: number;
  expirationDate?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  hostOnly?: boolean;
  session?: boolean;
}

export interface PlaywrightCookie {
  name: string; value: string; domain: string; path: string; expires: number;
  httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None';
}

export function domainMatches(cookieDomain: string, filters?: string[]): boolean {
  if (!filters?.length) return true;
  const host = cookieDomain.replace(/^\./, '').toLowerCase();
  return filters.some(filter => {
    const f = filter.replace(/^\./, '').toLowerCase();
    return host === f || host.endsWith(`.${f}`);
  });
}

function sameSiteOf(value: string | undefined): PlaywrightCookie['sameSite'] {
  const v = (value ?? '').toLowerCase();
  if (v === 'strict') return 'Strict';
  if (v === 'none' || v === 'no_restriction') return 'None';
  return 'Lax';
}

/** Accepts CDP, Playwright or Electron cookie objects and returns what BrowserContext.addCookies expects. */
export function toPlaywright(cookie: CookieRecord): PlaywrightCookie {
  const expiresRaw = cookie.expires ?? cookie.expirationDate;
  const isSession = cookie.session === true || expiresRaw === undefined || expiresRaw <= 0;
  const secure = Boolean(cookie.secure);
  let sameSite = sameSiteOf(cookie.sameSite);
  // Chromium rejects SameSite=None without Secure.
  if (sameSite === 'None' && !secure) sameSite = 'Lax';
  return {
    name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path || '/',
    expires: isSession ? -1 : Math.floor(Number(expiresRaw)), httpOnly: Boolean(cookie.httpOnly), secure, sameSite
  };
}

/**
 * The browser somebody names has to be on this computer or its own network. The address comes from a caller, and what is on
 * the internet would hear from this computer past the proxy of every account, whether it is a browser or not (#510).
 */
export function assertDevToolsNearby(endpoint: string): void {
  const host = URL.canParse(endpoint) && /^(?:https?|wss?):$/.test(new URL(endpoint).protocol) ? new URL(endpoint).hostname.replace(/^\[|\]$/g, '') : undefined;
  if (host && (isIP(host) ? isPrivateAddress(host) : isPrivateName(host))) return;
  throw new WaymarkError('USAGE', host
    ? `fromCdp reads a browser on this computer or its own network, and ${host} is neither: it would see this computer's own address, whatever proxy the profile has. Bring its port here, for example with ssh -L 9222:127.0.0.1:9222 ${host}, and use http://127.0.0.1:9222. Nothing was imported.`
    : 'fromCdp is the DevTools endpoint of a browser, such as http://127.0.0.1:9222. Nothing was imported.', { reason: host ? 'devtools-far' : 'devtools-address', example: { action: 'import', fromCdp: 'http://127.0.0.1:9222' } });
}

/** Reads every cookie from another Chromium-based browser through its DevTools endpoint, e.g. http://127.0.0.1:9222. */
export async function readCdpCookies(endpoint: string, timeoutMs = 15000): Promise<CookieRecord[]> {
  const base = endpoint.replace(/\/+$/, '');
  let wsUrl = base;
  if (/^https?:/i.test(base)) {
    const response = await fetch(`${base}/json/version`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`DevTools endpoint answered HTTP ${response.status}`);
    const info = await response.json() as { webSocketDebuggerUrl?: string };
    if (!info.webSocketDebuggerUrl) throw new Error('DevTools endpoint did not report webSocketDebuggerUrl');
    // Keep the host/port the caller used (it may be a tunnel), take only the path from the browser.
    const reported = new URL(info.webSocketDebuggerUrl);
    const given = new URL(base);
    wsUrl = `${given.protocol === 'https:' ? 'wss' : 'ws'}://${given.host}${reported.pathname}`;
  }
  return await new Promise<CookieRecord[]>((resolveCookies, reject) => {
    const socket = new WebSocket(wsUrl);
    const timer = setTimeout(() => { socket.close(); reject(new Error('Timed out reading cookies over DevTools')); }, timeoutMs);
    socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'Storage.getCookies' })));
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: { cookies: CookieRecord[] }; error?: { message: string } };
      if (message.id !== 1) return;
      clearTimeout(timer);
      socket.close();
      if (message.error) reject(new Error(message.error.message)); else resolveCookies(message.result?.cookies ?? []);
    });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`Cannot connect to ${wsUrl}`)); });
  });
}

/** Saved shape of session cookies between runs. `heldSince`: refused cookies are kept from the snapshot of then (#87). */
export interface SessionCookieFile { savedAt: number; cookies: CookieRecord[]; heldSince?: number }

export const SESSION_COOKIE_MAX_AGE_DAYS = 30;

/** Drops a stale snapshot; a browser that was closed for over a month should not resurrect old sessions. */
export function restorable(file: SessionCookieFile | undefined, now = Date.now()): CookieRecord[] {
  if (!file || !Array.isArray(file.cookies)) return [];
  if (now - file.savedAt > SESSION_COOKIE_MAX_AGE_DAYS * 86400_000) return [];
  return file.cookies.filter(cookie => cookie && cookie.name && cookie.domain);
}

/**
 * What the desktop app did with the session-cookie snapshot at startup (desktopMain.ts notes it, auth_status reports
 * it once). Same process, same module: the runtime runs inside Electron's main process in production.
 */
export interface CookieRestoreInfo {
  /** When the restore ran (ms since the epoch). */
  restoredAt: number;
  /** When the snapshot it used was written. */
  savedAt?: number;
  /** Session cookies put back. */
  restored: number;
  /** restored: a snapshot was used; none: there was no snapshot; stale: too old to use; disabled: persistSessionCookies is off. */
  snapshot: 'restored' | 'none' | 'stale' | 'disabled';
  /** Cookies of the snapshot the browser refused (#87): names and reasons, never values. */
  rejected?: Array<{ domain: string; path: string; name: string; reason: string }>;
}

/** Per profile (docs/profiles.md): each profile restores its own snapshot. */
const restoreInfo = new Map<string, CookieRestoreInfo>();
export function noteCookieRestore(info: Omit<CookieRestoreInfo, 'restoredAt'>, now = Date.now(), profile = 'default'): void { restoreInfo.set(profile, { ...info, restoredAt: now }); }
export function cookieRestoreInfo(profile = 'default'): CookieRestoreInfo | undefined { return restoreInfo.get(profile); }

/** URL Electron's cookies.set needs to scope a cookie. */
export function cookieUrl(cookie: CookieRecord): string {
  return `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path || '/'}`;
}
