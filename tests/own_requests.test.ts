import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { CookieAuthService } from '../src/browser/auth/CookieAuthService.js';
import { ownRequests } from '../src/browser/network/ProfileTransport.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { loadConfig } from '../src/config.js';

// What Waymark asks for itself in a profile (a sign-in check, a download) takes the profile's route or none: sent from
// this computer's own address, with the cookies of an account that has a proxy, it tells the site who is behind it.
async function site(t: TestContext, redirect?: string) {
  const seen: Array<{ url: string; cookie?: string }> = [];
  const server = createServer((req, res) => { seen.push({ url: req.url!, cookie: req.headers.cookie }); if (redirect) res.writeHead(302, { location: redirect }).end(); else res.end('hello'); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const config = (desktop = false) => ({
  ...loadConfig(desktop ? 'desktop' : 'server', { quiet: true }),
  profiles: { shop: { engine: 'chrome' as const, proxy: 'http://127.0.0.1:9' }, plain: { engine: 'chrome' as const } },
  proxy: { default: 'direct', rules: [{ match: ['*.far.test'], server: 'http://127.0.0.1:9' }] }
});

/** The runtime as CookieAuthService sees it, with a Chrome that holds one cookie for the site. */
function service(settings: ReturnType<typeof config>, host: string, routed?: typeof fetch): CookieAuthService {
  const cookie = { name: 'sid', value: 'x', domain: host, path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' as const };
  const jar = { cookies: async () => [cookie], addCookies: async () => undefined, clearCookies: async () => undefined };
  return new CookieAuthService({
    config: settings, driver: routed ? { profiles: {} } : undefined, pages: new Map(), authProbes: new Map(), assertNotPaused() {}, guard() {}, audit: { record() {} },
    ops: { launch: async () => undefined }, jarFor: async () => jar, fetchFor: () => routed,
    externalEngines: { chooseExternal: () => 'chrome', contextIfOpen: () => undefined }
  } as unknown as RuntimeState);
}

test('a sign-in check of a profile in Chrome goes over the route of the profile, with its cookies', async () => {
  const asked: Array<{ url: string; cookie: string | null }> = [];
  const route = (async (url: string, init: RequestInit) => { asked.push({ url, cookie: new Headers(init.headers).get('cookie') }); return new Response('hello'); }) as typeof fetch;
  await service(config(true), 'who.far.test', route).authStatus({ profile: 'shop', sites: ['http://who.far.test/me'] });
  assert.deepEqual(asked.map(item => item.url), ['http://who.far.test/me', 'http://who.far.test/me']);
  assert.ok(asked.some(item => item.cookie === 'sid=x'), 'Chrome\'s jar is not the window\'s, so the cookie is sent with the request');
});

test('without a route of its own nothing is asked from this computer\'s address for a profile behind a proxy', async t => {
  const { seen, base } = await site(t);
  const refused = await service(config(), '127.0.0.1').authStatus({ profile: 'shop', sites: ['http://who.far.test/me'] });
  assert.equal(refused.sites[0].state, 'unknown');
  assert.match(refused.sites[0].error!, /who\.far\.test\/me goes through http:\/\/127\.0\.0\.1:9 \(profile proxy\)/);
  // The same profile set, an address no rule sends to a proxy.
  await service(config(), '127.0.0.1').authStatus({ profile: 'plain', sites: [`${base}/me`] });
  assert.ok(seen.some(item => item.url === '/me' && item.cookie === 'sid=x'));
});

test('a redirect to an address behind a proxy is refused as well', async t => {
  const { base } = await site(t, 'http://cdn.far.test/file'), ask = ownRequests(config(), 'plain', undefined);
  const first = await ask(base, { redirect: 'manual' });
  assert.equal(first.status, 302);
  await assert.rejects(ask(first.headers.get('location')!), { code: 'USAGE', message: /cdn\.far\.test\/file goes through .*\(proxy\.rules\[0\]\)/ });
});
