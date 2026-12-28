import type { CookieRecord } from '../Cookies.js';

/**
 * Cookies written into a browser are read back (#87): Chromium drops some without an error, such as SameSite=None
 * without Secure, and a refused batch used to be swallowed. The report names each cookie that did not arrive by domain,
 * path and name with a reason; values never leave this module.
 */

export interface CookieRejection { domain: string; path: string; name: string; reason: string }
export interface CookieWriteReport { applied: number; rejected: CookieRejection[] }

type Written = Pick<CookieRecord, 'name' | 'domain' | 'path' | 'secure' | 'sameSite' | 'expires'> & { url?: string };
interface Jar { addCookies(cookies: any[]): Promise<void>; cookies(): Promise<Array<Pick<CookieRecord, 'name' | 'domain' | 'path'>>> }

const keyOf = (cookie: { name: string; domain?: string; path?: string }) => `${(cookie.domain ?? '').replace(/^\./, '').toLowerCase()}|${cookie.path || '/'}|${cookie.name}`;
const plainDomain = (cookie: Written) => cookie.domain || (cookie.url ? new URL(cookie.url).hostname : '');

/** Why a browser refuses a cookie, by the rules of RFC 6265bis Chromium applies; undefined when none of them does. */
export function knownRejection(cookie: Written, nowSeconds = Date.now() / 1000): string | undefined {
  const sameSite = String(cookie.sameSite ?? '').toLowerCase();
  if ((sameSite === 'none' || sameSite === 'no_restriction') && !cookie.secure) return 'SameSite=None without Secure';
  if (cookie.name.startsWith('__Secure-') && !cookie.secure) return '__Secure- prefix without Secure';
  if (cookie.name.startsWith('__Host-') && (!cookie.secure || (cookie.path ?? '/') !== '/' || (cookie.domain ?? '').startsWith('.'))) return '__Host- prefix needs Secure, path / and no Domain';
  if (typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires < nowSeconds) return 'already expired';
  return undefined;
}

/** Compare what was written with what the browser holds now. `errors`: keys whose write was refused, with the reason. */
export function verifyInjectedCookies(written: Written[], readBack: Array<Pick<CookieRecord, 'name' | 'domain' | 'path'>>, errors = new Map<string, string>()): CookieWriteReport {
  const present = new Set(readBack.map(keyOf));
  const rejected: CookieRejection[] = [];
  let applied = 0;
  for (const cookie of written) {
    const domain = plainDomain(cookie), key = keyOf({ ...cookie, domain });
    if (present.has(key)) { applied++; continue; }
    rejected.push({ domain, path: cookie.path || '/', name: cookie.name, reason: knownRejection(cookie) ?? errors.get(key) ?? 'dropped by the browser without an error' });
  }
  return { applied, rejected };
}

/** Write cookies; a refused batch is written one by one so one bad cookie does not cost the others; then verify. */
export async function writeCookies(jar: Jar, cookies: Written[]): Promise<CookieWriteReport> {
  if (!cookies.length) return { applied: 0, rejected: [] };
  const errors = new Map<string, string>();
  try { await jar.addCookies(cookies); }
  catch {
    for (const cookie of cookies) {
      await jar.addCookies([cookie]).catch(() => { errors.set(keyOf({ ...cookie, domain: plainDomain(cookie) }), 'refused by the browser'); });
    }
  }
  return verifyInjectedCookies(cookies, await jar.cookies(), errors);
}
