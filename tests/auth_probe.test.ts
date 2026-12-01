import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AuthProbe, extractAccount, looksLikeSignIn, parseSetCookie, span, type CookieJar, type JarCookie, type JarCookieInput } from '../src/browser/AuthProbe.js';
import { BUILTIN_RECIPES, hostMatches, loadRecipes, recipeFor, validateRecipe, type AuthRecipe } from '../src/browser/authRecipes.js';
import { WaymarkError } from '../src/errors.js';
import { siteList } from '../src/mcp/normalize.js';

// AuthProbe against a local site and an in-memory cookie jar shaped like Playwright's BrowserContext. The e2e
// (tests/auth_status_e2e.ts) runs the same checks against real Chrome.

/** Cookies matched the way a browser matches them (domain, path, secure, expiry). */
class FakeJar implements CookieJar {
  store: JarCookie[] = [];
  set(name: string, value: string, extra: Partial<JarCookie> = {}): void {
    this.store = this.store.filter(c => !(c.name === name && c.domain === (extra.domain ?? '127.0.0.1')));
    this.store.push({ name, value, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax', ...extra });
  }
  value(name: string): string | undefined { return this.store.find(c => c.name === name)?.value; }
  async cookies(urls?: string | string[]): Promise<JarCookie[]> {
    const live = this.store.filter(c => c.expires === -1 || c.expires * 1000 > Date.now());
    if (urls === undefined) return live.map(c => ({ ...c }));
    const list = Array.isArray(urls) ? urls : [urls];
    return live.filter(c => list.some(raw => {
      const url = new URL(raw);
      const domainOk = c.domain.startsWith('.') ? hostMatches(url.hostname, c.domain.slice(1)) : url.hostname === c.domain;
      return domainOk && url.pathname.startsWith(c.path) && (!c.secure || url.protocol === 'https:');
    })).map(c => ({ ...c }));
  }
  async addCookies(cookies: JarCookieInput[]): Promise<void> {
    for (const cookie of cookies) {
      this.store = this.store.filter(c => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
      this.store.push({ ...cookie });
    }
  }
  async clearCookies(options: { name?: string | RegExp; domain?: string | RegExp; path?: string | RegExp } = {}): Promise<void> {
    const hit = (want: string | RegExp | undefined, have: string) => want === undefined || (typeof want === 'string' ? want === have : want.test(have));
    this.store = this.store.filter(c => !(hit(options.name, c.name) && hit(options.domain, c.domain) && hit(options.path, c.path)));
  }
}

// The site: /account is for signed-in visitors (sid), and every request rotates sid, the way some sites do.
const requests: Array<{ path: string; cookie?: string; ua?: string; referer?: string }> = [];
const sids = new Set<string>(['sid-first-1f2e3d']);
let issued = 0;
let inFlight = 0;
let maxInFlight = 0;
const big = 'x'.repeat(300 * 1024);
async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://fixture');
  requests.push({ path: url.pathname, cookie: req.headers.cookie, ua: req.headers['user-agent'], referer: req.headers.referer });
  const sid = /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const signedIn = sid !== undefined && sids.has(sid);
  if (url.pathname === '/account') {
    if (!signedIn) { res.writeHead(302, { location: '/login?next=%2Faccount&token=abc' }); return void res.end(); }
    sids.delete(sid!);
    const next = `sid-rotated-${++issued}-9a8b7c`;
    sids.add(next);
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': [`sid=${next}; Path=/; HttpOnly`, 'seen=1; Max-Age=600; Path=/'] });
    return void res.end('<!doctype html><meta content="tester-account" name="user-login"><title>Account</title>Account of tester');
  }
  if (url.pathname === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); return void res.end('<form><input name=u><input type="password" name=p></form>'); }
  if (url.pathname === '/me') {
    if (!signedIn) { res.writeHead(302, { location: '/login' }); return void res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' }); return void res.end('<h1>Me</h1>');
  }
  if (url.pathname === '/same') { res.writeHead(200, { 'content-type': 'text/html' }); return void res.end('<h1>Hello</h1>'); }
  if (url.pathname === '/slow') { await new Promise(r => setTimeout(r, 1500)); res.writeHead(200); return void res.end('late'); }
  if (url.pathname === '/big') { res.writeHead(200, { 'content-type': 'text/html' }); return void res.end(`${big}MARKER`); }
  if (url.pathname === '/wall') { res.writeHead(403, { 'content-type': 'text/html' }); return void res.end('<title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/x"></script>'); }
  if (url.pathname.startsWith('/busy/')) {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(r => setTimeout(r, 120));
    inFlight--;
    res.writeHead(200, { 'content-type': 'text/html' }); return void res.end('<h1>busy</h1>');
  }
  res.writeHead(404); res.end();
}
const server = createServer((req, res) => { void handle(req, res); });
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(() => server.close());

const recipe = (extra: Partial<AuthRecipe> & { path?: string } = {}): AuthRecipe => {
  const { path, ...rest } = extra;
  return { site: '127.0.0.1', probe: { url: `${site}${path ?? '/account'}`, loggedIn: { status: 200 }, loggedOut: { redirectTo: '/login' } }, sessionCookies: ['sid'], account: { meta: 'user-login' }, ...rest };
};
function probe(jar: FakeJar, options: Partial<ConstructorParameters<typeof AuthProbe>[0]> = {}): AuthProbe {
  return new AuthProbe({ jar: () => jar, builtin: [], recipes: [recipe()], userAgent: async () => 'Mozilla/5.0 WaymarkTest', restoreInfo: () => undefined, ...options });
}
const count = (path: string) => requests.filter(r => r.path === path).length;

test('Set-Cookie lines are stored the way a browser stores them', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  assert.deepEqual(parseSetCookie('sid=abc; Path=/; HttpOnly', 'https://app.example.com/a/b', now), { kind: 'set', cookie: { name: 'sid', value: 'abc', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' } });
  const scoped = parseSetCookie('t=1; Domain=.example.com; Max-Age=60; Secure; SameSite=None', 'https://app.example.com/a/b', now);
  assert.equal(scoped?.kind === 'set' && scoped.cookie.domain, '.example.com');
  assert.equal(scoped?.kind === 'set' && scoped.cookie.expires, now / 1000 + 60);
  assert.equal(scoped?.kind === 'set' && scoped.cookie.path, '/a', 'default path is the directory of the request');
  assert.deepEqual(parseSetCookie('sid=; Max-Age=0; Path=/', 'https://example.com/', now), { kind: 'delete', name: 'sid', domain: 'example.com', path: '/' });
  assert.equal(parseSetCookie('sid=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'https://example.com/', now)?.kind, 'delete');
  assert.equal(parseSetCookie('a=1; Domain=evil.com', 'https://example.com/', now), undefined, 'a Domain the host is not in');
  assert.equal(parseSetCookie('a=1; Domain=com', 'https://example.com/', now), undefined, 'a top-level domain');
  assert.equal(parseSetCookie('a=1; Secure', 'http://example.com/', now), undefined, 'Secure over plain http');
  assert.equal(parseSetCookie('a=1; Secure', 'http://localhost:3000/', now)?.kind, 'set', 'Secure on localhost is allowed, as in Chrome');
  assert.equal(parseSetCookie('__Host-a=1; Secure; Path=/; Domain=example.com', 'https://example.com/', now), undefined);
  assert.equal(parseSetCookie('__Host-a=1; Secure; Path=/', 'https://example.com/', now)?.kind, 'set');
  assert.equal(parseSetCookie('__Secure-a=1', 'https://example.com/', now), undefined);
  assert.equal(parseSetCookie('a=1; SameSite=None', 'https://example.com/', now), undefined, 'SameSite=None needs Secure');
  assert.equal(parseSetCookie('novalue', 'https://example.com/', now), undefined);
  const far = parseSetCookie('a=1; Max-Age=999999999', 'https://example.com/', now);
  assert.equal(far?.kind === 'set' && far.cookie.expires, now / 1000 + 400 * 86400, 'capped at 400 days like Chrome');
});

test('recipes: built-ins are unverified, the owner\'s are checked and replace them', () => {
  assert.deepEqual(BUILTIN_RECIPES.map(r => r.site), ['github.com', 'google.com', 'x.com', 'claude.ai']);
  assert.ok(BUILTIN_RECIPES.every(r => r.verified === false && validateRecipe(r).length === 0));
  const { recipes, errors } = loadRecipes([
    { site: 'github.com', probe: { url: 'https://github.com/settings', loggedIn: { status: 200 }, loggedOut: { redirectTo: '/login' } } },
    { site: 'bad.example', probe: { url: 'https://elsewhere.example/', loggedIn: { status: 200 }, loggedOut: { nope: 1 } } },
    { site: 'nothing' }
  ]);
  const github = recipes.find(r => r.site === 'github.com')!;
  assert.equal(github.probe.url, 'https://github.com/settings');
  assert.equal(github.verified, true, 'an owner recipe counts as verified unless it says otherwise');
  assert.ok(errors.some(e => /bad\.example: probe\.url must be on bad\.example/.test(e)), errors.join('\n'));
  assert.ok(errors.some(e => /loggedOut\.nope is not a matcher field/.test(e)));
  assert.ok(errors.some(e => /nothing: probe is required/.test(e)));
  assert.equal(recipeFor(recipes, 'gist.github.com')?.site, 'github.com');
  assert.equal(recipeFor(recipes, 'twitter.com')?.site, 'x.com');
  assert.equal(recipeFor(recipes, 'accounts.google.com')?.site, 'google.com');
  assert.equal(recipeFor(recipes, 'notgithub.com'), undefined);
});

test('sites are named by host or address; anything else is USAGE', () => {
  const p = new AuthProbe({ jar: () => new FakeJar() });
  assert.equal(p.target('GitHub.com').key, 'recipe:github.com');
  assert.equal(p.target('https://www.github.com/settings').key, 'recipe:github.com');
  assert.equal(p.target('github.com/foo').site, 'github.com');
  const intranet = p.target('https://intranet.example.com/me?x=1#top');
  assert.deepEqual([intranet.site, intranet.url], ['intranet.example.com', 'https://intranet.example.com/me?x=1']);
  assert.equal(p.target('intranet.example.com').url, undefined, 'a bare host without a recipe is not fetched');
  for (const bad of ['', 'not a host', 'ftp://example.com/', 'https://user:pw@example.com/']) {
    assert.throws(() => p.target(bad), (error: unknown) => error instanceof WaymarkError && error.code === 'USAGE', bad);
  }
  assert.deepEqual(siteList('github.com, x.com  claude.ai'), ['github.com', 'x.com', 'claude.ai']);
  assert.deepEqual(siteList(['github.com']), ['github.com']);
  assert.equal(siteList(undefined), undefined);
});

test('signed in: one GET with the site\'s cookies, logged_in, no cookie values anywhere, rotated session written back', async () => {
  const jar = new FakeJar();
  jar.set('sid', 'sid-first-1f2e3d');
  jar.set('logged_in', 'yes', { expires: Math.floor(Date.now() / 1000) + 365 * 86400, httpOnly: false });
  const before = count('/account');
  const result = await probe(jar).check({ sites: ['127.0.0.1'] });
  assert.equal(count('/account'), before + 1, 'exactly one request');
  const entry = result.sites[0];
  assert.deepEqual([entry.site, entry.state, entry.confidence, entry.method], ['127.0.0.1', 'logged_in', 'high', 'probe:recipe']);
  assert.equal(entry.evidence, 'GET /account → 200');
  assert.deepEqual(entry.session, { cookie: 'sid', kind: 'browser-session', serverExpiry: 'unknown', note: 'kept across restarts by Waymark (persistSessionCookies); the server may end it earlier' });
  assert.equal(entry.account, undefined, 'no account name unless asked');
  const sent = requests[requests.length - 1];
  assert.match(sent.cookie ?? '', /sid=sid-first-1f2e3d/);
  assert.equal(sent.ua, 'Mozilla/5.0 WaymarkTest');
  assert.equal(sent.referer, undefined, 'no Referer, as for an address typed into the address bar');
  // The site rotated sid: the browser now holds the new one, so its session survives the probe.
  assert.match(jar.value('sid') ?? '', /^sid-rotated-\d+-9a8b7c$/);
  assert.ok(sids.has(jar.value('sid')!));
  assert.equal(jar.value('seen'), '1');
  const text = JSON.stringify(result);
  for (const secret of ['sid-first-1f2e3d', jar.value('sid')!, 'yes']) assert.equal(text.includes(`"${secret}"`) || text.includes(`=${secret}`), false, secret);
});

test('the GitHub trap: only a long-lived logged_in=yes left, the site says signed out', async () => {
  const jar = new FakeJar();
  jar.set('logged_in', 'yes', { expires: Math.floor(Date.now() / 1000) + 365 * 86400, httpOnly: false });
  const entry = (await probe(jar).check({ sites: ['127.0.0.1'] })).sites[0];
  assert.deepEqual([entry.state, entry.method, entry.confidence], ['logged_out', 'probe:recipe', 'high']);
  assert.equal(entry.evidence, 'GET /account → 302 /login', 'paths only: no query (it may carry tokens)');
  assert.equal(entry.session, undefined);
  const offline = (await probe(jar).check({ sites: ['127.0.0.1'], mode: 'cookies' })).sites[0];
  assert.deepEqual([offline.state, offline.method, offline.evidence], ['logged_out', 'cookies', 'no sid cookie']);
  const none = (await probe(new FakeJar()).check({ sites: ['127.0.0.1', 'blog.example'], mode: 'cookies' })).sites;
  assert.deepEqual(none.map(s => [s.state, s.confidence, s.evidence]), [['logged_out', 'high', 'no cookies for this site'], ['logged_out', 'medium', 'no cookies for this site']]);
});

test('browserFetch (the desktop app): the session sends and stores cookies, the probe sets no cookie header', async () => {
  const jar = new FakeJar();
  jar.set('sid', [...sids][0]);
  const calls: Array<{ credentials?: RequestCredentials; cookie: string | null }> = [];
  // Stands in for Electron's net: with credentials "include" the session adds its own cookies.
  const browserFetch = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ credentials: init.credentials, cookie: headers.get('cookie') });
    if (init.credentials === 'include') headers.set('cookie', (await jar.cookies([url])).map(c => `${c.name}=${c.value}`).join('; '));
    return await fetch(url, { ...init, headers });
  }) as typeof fetch;
  const before = jar.value('sid');
  const entry = (await probe(jar, { browserFetch }).check({ sites: ['127.0.0.1'] })).sites[0];
  assert.deepEqual([entry.state, entry.method], ['logged_in', 'probe:recipe']);
  assert.deepEqual(calls, [{ credentials: 'include', cookie: null }]);
  assert.equal(jar.value('sid'), before, 'Set-Cookie is left to the session, not written by the probe');
  calls.length = 0;
  await probe(jar, { browserFetch, recipes: [] }).check({ sites: [`${site}/same`] });
  assert.deepEqual(calls.map(c => c.credentials).sort(), ['include', 'omit']);
  assert.ok(calls.every(c => c.cookie === null));
});

test('answers are reused for 60 s; refresh asks again; account only when asked and from cache too', async () => {
  const jar = new FakeJar();
  const sid = 'sid-cache-77aa';
  sids.add(sid);
  jar.set('sid', sid);
  let clock = Date.now();
  const p = probe(jar, { now: () => clock });
  const first = await p.check({ sites: ['127.0.0.1'] });
  const n = count('/account');
  const second = await p.check({ sites: ['127.0.0.1'] });
  assert.equal(count('/account'), n, 'no new request within 60 s');
  assert.equal(second.sites[0].cached, true);
  assert.equal(second.sites[0].state, first.sites[0].state);
  // The cached answer did not read the account name: asking for it asks the site.
  const named = await p.check({ sites: ['127.0.0.1'], account: true });
  assert.equal(count('/account'), n + 1);
  assert.equal(named.sites[0].account, 'tester-account');
  const namedAgain = await p.check({ sites: ['127.0.0.1'], account: true });
  assert.equal(namedAgain.sites[0].cached, true);
  assert.equal(namedAgain.sites[0].account, 'tester-account');
  assert.equal((await p.check({ sites: ['127.0.0.1'] })).sites[0].account, undefined);
  await p.check({ sites: ['127.0.0.1'], refresh: true });
  assert.equal(count('/account'), n + 2);
  clock += 61000;
  await p.check({ sites: ['127.0.0.1'] });
  assert.equal(count('/account'), n + 3, 'stale after 60 s');
});

test('mode "cookies" sends nothing and reports cookie metadata only', async () => {
  const jar = new FakeJar();
  jar.set('sid', 'sid-offline-31', { expires: Math.floor(Date.now() / 1000) + 13 * 86400 + 600 });
  jar.set('wordpress_logged_in_8f3a9c', 'secret-value', { domain: 'blog.example' });
  jar.set('other', 'v', { domain: 'blog.example', httpOnly: false });
  const n = requests.length;
  const result = await probe(jar).check({ sites: ['127.0.0.1', 'blog.example'], mode: 'cookies' });
  assert.equal(requests.length, n);
  const [local, blog] = result.sites;
  assert.deepEqual([local.state, local.confidence, local.method], ['logged_in', 'low', 'cookies']);
  assert.equal(local.session?.cookie, 'sid');
  assert.equal(local.session?.expiresIn, '13d');
  assert.equal(local.session?.kind, 'persistent');
  assert.deepEqual([blog.state, blog.method], ['unknown', 'cookies']);
  assert.deepEqual(blog.session, { cookies: 2, sessionLike: 1, kind: 'browser-session', note: 'kept across restarts by Waymark (persistSessionCookies); the server may end it earlier' });
  const text = JSON.stringify(result);
  assert.equal(text.includes('wordpress_logged_in'), false, 'names of cookies outside recipes are not returned');
  assert.equal(text.includes('secret-value') || text.includes('sid-offline-31'), false);
});

test('unverified recipes give medium confidence; a response no matcher expects is unknown', async () => {
  const jar = new FakeJar();
  const sid = 'sid-unverified-1';
  sids.add(sid);
  jar.set('sid', sid);
  const unverified = await probe(jar, { recipes: [recipe({ verified: false })] }).check({ sites: ['127.0.0.1'] });
  assert.deepEqual([unverified.sites[0].state, unverified.sites[0].confidence, unverified.sites[0].recipe], ['logged_in', 'medium', 'unverified']);
  const odd = await probe(jar, { recipes: [recipe({ path: '/nowhere' })] }).check({ sites: ['127.0.0.1'] });
  assert.equal(odd.sites[0].state, 'unknown');
  assert.match(odd.sites[0].evidence!, /GET \/nowhere → 404 \(matches neither loggedIn nor loggedOut; check the recipe\)/);
});

test('limits: 8 s (here 300 ms) per site, 256 KB of body, bot walls are not answers', async () => {
  const jar = new FakeJar();
  jar.set('sid', 'any');
  const slow = await probe(jar, { timeoutMs: 300, recipes: [recipe({ path: '/slow' })] }).check({ sites: ['127.0.0.1'] });
  assert.equal(slow.sites[0].state, 'unknown');
  assert.equal(slow.sites[0].error, 'timed out after 300 ms');
  assert.match(slow.sites[0].evidence!, /GET \/slow → timed out/);
  const bigRecipe = recipe({ path: '/big', probe: { url: `${site}/big`, loggedIn: { bodyIncludes: 'MARKER' }, loggedOut: { bodyExcludes: 'MARKER' } } });
  const truncated = await probe(jar, { recipes: [bigRecipe] }).check({ sites: ['127.0.0.1'] });
  assert.equal(truncated.sites[0].state, 'logged_out', 'the marker after 256 KB was not read');
  const wall = await probe(jar, { recipes: [recipe({ path: '/wall' })] }).check({ sites: ['127.0.0.1'] });
  assert.deepEqual([wall.sites[0].state, wall.sites[0].evidence], ['unknown', 'GET /wall → 403 (bot check)']);
});

test('sites without a recipe: an address is compared with and without cookies; a bare host is not fetched', async () => {
  const jar = new FakeJar();
  const sid = 'sid-compare-5';
  sids.add(sid);
  jar.set('sid', sid);
  const p = probe(jar, { recipes: [] });
  const signedIn = (await p.check({ sites: [`${site}/me`] })).sites[0];
  assert.deepEqual([signedIn.state, signedIn.confidence, signedIn.method], ['logged_in', 'medium', 'probe:compare']);
  assert.match(signedIn.evidence!, /^with cookies GET \/me → 200; without → 302 \/login → 200 \(only without cookies it asks to sign in\)$/);
  const anonymous = requests.filter(r => r.path === '/me').at(-1)!;
  assert.equal(anonymous.cookie, undefined, 'the comparison request carries no cookies');
  sids.delete(sid);
  const signedOut = (await p.check({ sites: [`${site}/me`], refresh: true })).sites[0];
  assert.deepEqual([signedOut.state, signedOut.method], ['logged_out', 'probe:compare']);
  const same = (await p.check({ sites: [`${site}/same`] })).sites[0];
  assert.deepEqual([same.state, same.confidence], ['unknown', 'low']);
  const n = requests.length;
  const bare = (await p.check({ sites: ['intranet.example.com'] })).sites[0];
  assert.equal(requests.length, n);
  assert.match(bare.hint!, /No recipe for this site\. Pass sites:\["https:\/\/intranet\.example\.com\//);
  const empty = new FakeJar();
  const nothing = (await probe(empty).check({ sites: ['127.0.0.1'] })).sites[0];
  assert.deepEqual([nothing.state, nothing.evidence], ['logged_out', 'no cookies for this site']);
  assert.equal(requests.length, n, 'no cookies, no request');
});

test('at most 4 sites at a time; skipped origins; default sites; USAGE for bad calls', async () => {
  const jar = new FakeJar();
  jar.set('sid', 'busy');
  maxInFlight = 0;
  const busy = await probe(jar, { recipes: [] }).check({ sites: Array.from({ length: 7 }, (_, i) => `${site}/busy/${i}`) });
  assert.equal(busy.sites.length, 7);
  assert.ok(maxInFlight <= 4 && maxInFlight >= 2, `max in flight ${maxInFlight}`);
  const n = requests.length;
  const held = await probe(jar, { takeover: () => new Set([site]) }).check({ sites: ['127.0.0.1'] });
  assert.deepEqual([held.sites[0].state, held.sites[0].reason], ['skipped', 'human_takeover']);
  const own = await probe(jar, { refuseOrigins: [site] }).check({ sites: ['127.0.0.1'] });
  assert.deepEqual([own.sites[0].state, own.sites[0].reason], ['skipped', 'waymark']);
  assert.equal(requests.length, n);
  // Left out: recipe sites that have cookies (not github.com here), then auth.sites.
  const defaults = await probe(jar, { builtin: BUILTIN_RECIPES, sites: ['intranet.example.com', 'not a host'] }).check({ mode: 'cookies' });
  assert.deepEqual(defaults.sites.map(s => s.site), ['127.0.0.1', 'intranet.example.com']);
  assert.ok(defaults.warnings?.some(w => /auth\.sites "not a host"/.test(w)));
  const usage = (error: unknown) => error instanceof WaymarkError && error.code === 'USAGE';
  await assert.rejects(() => probe(jar).check({ sites: Array.from({ length: 21 }, (_, i) => `s${i}.example`) }), usage);
  await assert.rejects(() => probe(jar).check({ mode: 'sideways' as 'probe' }), usage);
});

test('cookieRestore rides on the first call only', async () => {
  const restoredAt = Date.parse('2026-11-30T08:55:40Z');
  const p = new AuthProbe({ jar: () => new FakeJar(), builtin: [], restoreInfo: () => ({ restoredAt, savedAt: restoredAt - 2 * 3600 * 1000 - 5000, restored: 12, snapshot: 'restored' }) });
  const first = await p.check({ mode: 'cookies' });
  assert.deepEqual(first.cookieRestore, { restoredAt: '2026-11-30T08:55:40.000Z', snapshotAge: '2h', restored: 12 });
  assert.deepEqual(Object.keys(first), ['checkedAt', 'cookieRestore', 'sites']);
  assert.equal((await p.check({ mode: 'cookies' })).cookieRestore, undefined);
  const none = new AuthProbe({ jar: () => new FakeJar(), builtin: [], restoreInfo: () => ({ restoredAt, restored: 0, snapshot: 'none' }) });
  assert.deepEqual((await none.check({ mode: 'cookies' })).cookieRestore, { restoredAt: '2026-11-30T08:55:40.000Z', restored: 0, snapshot: 'none' });
});

test('helpers: spans, sign-in addresses, account names', () => {
  assert.deepEqual([span(13 * 86400000 + 5), span(2 * 3600000 + 1), span(40 * 60000), span(20000), span(-1)], ['13d', '2h', '40m', '20s', 'expired']);
  assert.equal(looksLikeSignIn('https://x.com/i/flow/login?redirect=1'), true);
  assert.equal(looksLikeSignIn('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(looksLikeSignIn('https://example.com/blog/login-tips'), false);
  const github = BUILTIN_RECIPES[0];
  assert.equal(extractAccount(github, '<meta name="user-login" content="octo&amp;cat">'), 'octo&cat');
  assert.equal(extractAccount(github, '<meta content=\'mona\' name=\'user-login\'>'), 'mona');
  assert.equal(extractAccount(github, '<meta name="user-login" content="">'), undefined);
  const google = BUILTIN_RECIPES[1];
  assert.equal(extractAccount(google, '["gaia.l.a.r",[["gaia.l.a",1,"Ada Lovelace","ada@example.com"]]]'), 'Ada Lovelace');
});
