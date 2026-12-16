import { net, session, type Session } from 'electron';
import { Readable } from 'node:stream';

/**
 * fetch() over the browser's own network stack (Electron net), for requests Waymark makes outside the tabs: auth_status
 * probes and the download tool. Unlike Node's fetch it goes through the proxy the browser uses (a system proxy such as
 * Clash's included) with the browser's TLS. Redirects are never followed: a 3xx comes back as is, with its Location.
 *
 * credentials: "include" lets the session send its own cookies and store the cookies the answer sets (on redirects too),
 * exactly as a tab would; anything else sends none, and a cookie header the caller sets is passed through unchanged.
 * (session.fetch() cannot do this: it throws on redirect: "manual".) See SessionFetchOptions for proxies that ask for a user name.
 */
export interface SessionFetchOptions {
  /** Answers a proxy's request for a user name (proxies from the settings, docs/proxy.md). */
  proxyLogin?: (authInfo: { isProxy: boolean; host: string; port: number }) => { username: string; password: string } | undefined;
  /** The session's cookie jar stays empty (electron-main.ts anonymousSession): "include" then sends no cookie. */
  cookieless?: boolean;
  /**
   * Behind a proxy that asks for a user name, a request with a Referer header set by hand fails with
   * ERR_BLOCKED_BY_CLIENT when it is sent again with the answer; such requests go without one.
   */
  dropReferer?: boolean;
}

export function profileFetch(
  getSession: (profile: string) => { session: Session; ready: Promise<void> },
  applyProxy: (session: Session, profile: string) => Promise<void>,
  needsLogin: (profile: string) => boolean,
  proxyLogin: SessionFetchOptions['proxyLogin'],
  anonymous = new Map<string, Promise<Session>>()
): (profile: string) => typeof fetch {
  function anonymousSession(profile: string): Promise<Session> {
    let pending = anonymous.get(profile);
    if (!pending) {
      pending = (async () => {
        const twin = session.fromPartition(`waymark-anonymous-${profile}`);
        twin.webRequest.onHeadersReceived((details, callback) => {
          const headers = Object.fromEntries(Object.entries(details.responseHeaders ?? {}).filter(([name]) => name.toLowerCase() !== 'set-cookie'));
          callback({ responseHeaders: headers });
        });
        await applyProxy(twin, profile);
        return twin;
      })();
      anonymous.set(profile, pending);
    }
    return pending;
  }
  return profile => (async (input, init) => {
    const login = needsLogin(profile);
    // Cookieless requests (egress geo probes in read-only `profiles` listing, Gecko pre-launch probes, half-open
    // circuit probes, and unsigned auth comparisons) use the ephemeral anonymous partition so they never materialize
    // the profile's persistent Electron session or trigger PersonaApplier disk writes.
    if (init?.credentials !== 'include') {
      return sessionFetch(await anonymousSession(profile), { proxyLogin, cookieless: login, dropReferer: login })(input, init);
    }
    const store = getSession(profile);
    await store.ready;
    return sessionFetch(store.session, { proxyLogin, dropReferer: login })(input, init);
  });
}

export function sessionFetch(session: Session, options: SessionFetchOptions = {}): typeof fetch {
  const { proxyLogin, cookieless = false, dropReferer = false } = options;
  return ((input: string | URL | Request, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // cookieless: a session whose cookie jar stays empty (electron-main.ts anonymousSession), so "include" sends no cookie
    // yet lets a proxy's sign-in request be answered.
    const browserCookies = init.credentials === 'include' || cookieless;
    const request = net.request({ url, method: init.method ?? 'GET', session, redirect: 'manual', useSessionCookies: browserCookies, credentials: browserCookies ? 'include' : 'omit' });
    new Headers(init.headers).forEach((value, name) => { if (!(dropReferer && name === 'referer')) request.setHeader(name, value); });
    const signal = init.signal;
    let settled = false;
    const settle = (fn: () => void) => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); fn(); };
    function onAbort() { request.abort(); settle(() => reject(signal?.reason ?? new Error('aborted'))); }
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    request.on('redirect', (status, _method, redirectUrl, raw) => {
      const headers = toHeaders(raw);
      if (!headers.has('location')) headers.set('location', redirectUrl);
      request.abort();
      settle(() => resolve(new Response(null, { status, headers })));
    });
    request.on('response', response => {
      const body = [101, 204, 205, 304].includes(response.statusCode) ? null : Readable.toWeb(response as unknown as Readable) as ReadableStream;
      settle(() => resolve(new Response(body, { status: response.statusCode, statusText: response.statusMessage, headers: toHeaders(response.headers) })));
    });
    // A proxy that asks for a user name gets the one from the settings (the tabs get it through app 'login').
    request.on('login', (authInfo, callback) => {
      const answer = proxyLogin?.(authInfo);
      if (answer) callback(answer.username, answer.password); else callback();
    });
    request.on('error', error => settle(() => reject(error)));
    request.end();
  })) as typeof fetch;
}

function toHeaders(raw: Record<string, string | string[]>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) for (const item of Array.isArray(value) ? value : [value]) headers.append(name, String(item));
  return headers;
}
