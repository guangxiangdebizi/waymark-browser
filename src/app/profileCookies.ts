import type { Cookie, Session } from 'electron';
import { cookieUrl, toPlaywright, type CookieRecord } from '../browser/Cookies.js';

/** Cookies of a named profile for the runtime (default uses the DevTools context), in Playwright's shape. */
export function profileCookieOps(profileSession: (profile: string) => Promise<{ session: Session; ready: Promise<void> }>) {
  return async (profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown> => {
    const store = await profileSession(profile);
    await store.ready;
    const jar = store.session.cookies;
    const shape = (c: Cookie) => ({
      name: c.name, value: c.value, domain: c.domain ?? '', path: c.path ?? '/', expires: c.session || !c.expirationDate ? -1 : c.expirationDate,
      httpOnly: Boolean(c.httpOnly), secure: Boolean(c.secure), sameSite: c.sameSite === 'strict' ? 'Strict' : c.sameSite === 'no_restriction' ? 'None' : 'Lax'
    });
    if (op === 'get') {
      const urls = Array.isArray(arg) ? arg.map(String) : typeof arg === 'string' ? [arg] : [];
      if (!urls.length) return (await jar.get({})).map(shape);
      const seen = new Map<string, ReturnType<typeof shape>>();
      for (const url of urls) for (const c of await jar.get({ url })) seen.set(`${c.domain}|${c.path}|${c.name}`, shape(c));
      return [...seen.values()];
    }
    if (op === 'set') {
      for (const raw of (Array.isArray(arg) ? arg : []) as CookieRecord[]) {
        const c = toPlaywright(raw);
        // Playwright's convention: a leading dot makes a domain cookie, none a host-only one.
        await jar.set({
          url: cookieUrl(c), name: c.name, value: c.value, path: c.path, domain: c.domain.startsWith('.') ? c.domain : undefined, secure: c.secure, httpOnly: c.httpOnly,
          ...(c.expires > 0 ? { expirationDate: c.expires } : {}), sameSite: c.sameSite === 'Strict' ? 'strict' : c.sameSite === 'None' ? 'no_restriction' : 'lax'
        });
      }
      await jar.flushStore().catch(() => undefined);
      return null;
    }
    const filter = (arg ?? {}) as { name?: string; domain?: string; path?: string };
    for (const c of await jar.get({})) {
      if (filter.name !== undefined && c.name !== filter.name) continue;
      if (filter.domain !== undefined && c.domain !== filter.domain) continue;
      if (filter.path !== undefined && c.path !== filter.path) continue;
      await jar.remove(cookieUrl({ ...c, domain: c.domain ?? '' }), c.name).catch(() => undefined);
    }
    return null;
  };
}
