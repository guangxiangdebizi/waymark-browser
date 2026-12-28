import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { AuthProbe, type JarCookie } from '../src/browser/AuthProbe.js';
import { CookieAuthService } from '../src/browser/auth/CookieAuthService.js';
import { BUILTIN_RECIPES, recipeFor } from '../src/browser/authRecipes.js';
import { browserOsDeclaredCdp, chromiumLockHeld, discoverSources } from '../src/browser/cookies/browserDiscovery.js';
import { expandSsoDomains, regionalVariants } from '../src/browser/cookies/ssoDomains.js';
import { readCdpLocalStorage, writeLocalStorage } from '../src/browser/cookies/storageTransfer.js';
import { knownRejection, verifyInjectedCookies, writeCookies } from '../src/browser/cookies/verifyCookies.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { holdRefused, withHeld } from '../src/browser/cookies/heldCookies.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

const LA = 'C:/Users/demo/AppData/Local';

test('#87: BrowserClaw is discovered, with the live DevTools port BrowserOS declares in ~/.browseros/config.json', () => {
  const claw = `${LA}/BrowserClaw/User Data`;
  const files = new Set([claw, `${claw}/Default/Network/Cookies`, `${claw}/lockfile`, 'C:/Users/demo/.browseros/config.json']);
  const texts: Record<string, string> = { 'C:/Users/demo/.browseros/config.json': JSON.stringify({ version: 2, server: { cdp_port: 9138, mcp_port: 9100 } }) };
  const scan = (held: boolean) => discoverSources({
    platform: 'win32', env: { LOCALAPPDATA: LA, APPDATA: 'C:/Users/demo/AppData/Roaming' }, home: 'C:/Users/demo',
    exists: p => files.has(p), readdir: p => p === claw ? ['Default'] : [], readText: p => texts[p] ?? '', lockHeld: () => held
  });
  const running = scan(true).find(source => source.browser === 'browserclaw');
  assert.ok(running, 'BrowserClaw/User Data is a known root');
  assert.equal(running.displayName, 'BrowserClaw — Default');
  assert.equal(running.channel, 'cdp');
  assert.equal(running.liveEndpoint, 'http://127.0.0.1:9138');
  const closed = scan(false).find(source => source.browser === 'browserclaw');
  assert.equal(closed?.liveEndpoint, undefined, 'a declared port of a browser that is not running is not offered');
  assert.equal(closed?.channel, 'sqlite');
  assert.equal(browserOsDeclaredCdp('C:/Users/demo', p => p in texts, p => '{"ports":{"remoteDebugging":"9222"}}'), 'http://127.0.0.1:9222');
  assert.equal(browserOsDeclaredCdp('C:/Users/demo', () => true, () => '{"mcp":{"port":9100}}'), undefined, 'a port not named for DevTools is not taken');
});

test('#87: a lock left by a crashed browser is not "in use"; a live one is', () => {
  const me = hostname();
  assert.equal(chromiumLockHeld('/p', 'linux', { readLink: () => `${me}-${process.pid}` }), true);
  assert.equal(chromiumLockHeld('/p', 'linux', { readLink: () => `${me}-2147483646`, alive: () => false }), false);
  assert.equal(chromiumLockHeld('/p', 'linux', { readLink: () => 'other-host-123', alive: () => false }), true, 'another machine on a shared folder');
  assert.equal(chromiumLockHeld('/p', 'linux', { readLink: () => { throw new Error('ENOENT'); } }), false);
  assert.equal(chromiumLockHeld('C:/p', 'win32', { exists: () => true, open: () => undefined }), false, 'a lockfile that opens is left over');
  assert.equal(chromiumLockHeld('C:/p', 'win32', { exists: () => true, open: () => { throw new Error('EBUSY'); } }), true);
});

test('#87: without injected probes a running browser is found by its DevToolsActivePort file', { skip: process.platform === 'win32' ? 'POSIX layout' : false }, () => {
  const home = mkdtempSync(join(tmpdir(), 'wm-87-home-'));
  try {
    const dir = join(home, '.config', 'google-chrome');
    mkdirSync(join(dir, 'Default', 'Network'), { recursive: true });
    writeFileSync(join(dir, 'Default', 'Network', 'Cookies'), '');
    writeFileSync(join(dir, 'DevToolsActivePort'), '9333\n/devtools/browser/abc\n');
    const found = discoverSources({ platform: 'linux', env: {}, home }).find(source => source.browser === 'chrome');
    assert.equal(found?.liveEndpoint, 'http://127.0.0.1:9333');
    assert.equal(found?.locked, true);
  } finally { removeDir(home); }
});

test('#87: regional Google sign-in cookies present in the source come with google.com; docs.google.com already did', () => {
  const jar = ['.google.com', '.google.com.sg', '.docs.google.com', '.google.co.uk', 'accounts.google.com', '.notgoogle.de', '.google.com.sg.example.io'];
  assert.deepEqual(regionalVariants(['google.com', 'mail.google.com'], jar), ['google.com.sg', 'google.co.uk']);
  assert.deepEqual(regionalVariants(['qcc.com'], jar), [], 'only brands that sign in on their country domains');
  assert.ok(expandSsoDomains(['google.com']).includes('docs.google.com'));
});

function service(jar: { cookies(): Promise<JarCookie[]>; addCookies(list: JarCookie[]): Promise<void> }, auditDir: string) {
  const base = loadConfig('server', { quiet: true });
  return new CookieAuthService({
    config: { ...base, audit: { ...base.audit, directory: auditDir } }, audit: new AuditLog(auditDir),
    async jarFor() { return jar as never; }, async privilegedHook() { return undefined; },
    ops: { async launch() {} } as never, helperPages: new WeakSet()
  } as never);
}

/** A jar that behaves like Chromium: a __Host- cookie with a Domain is dropped without an error. */
function chromiumLikeJar() {
  const store: JarCookie[] = [];
  return {
    store,
    async cookies() { return store.map(c => ({ ...c })); },
    async addCookies(list: JarCookie[]) { for (const c of list) if (!(c.name.startsWith('__Host-') && c.domain.startsWith('.'))) store.push(c); }
  };
}

test('#87: written cookies are read back; one valid and one invalid gives applied 1, rejected 1, and no value anywhere', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-87-import-'));
  try {
    const jar = chromiumLikeJar();
    const cookies = [
      { name: 'good', value: 'VALUE-GOOD-1', domain: '.qcc.com', path: '/', secure: true, sameSite: 'Lax' },
      { name: '__Host-cross', value: 'VALUE-BAD-2', domain: '.qcc.com', path: '/', secure: true, sameSite: 'Lax' },
      { name: 'QCCSESSID', value: 'VALUE-BOUND-3', domain: 'www.qcc.com', path: '/', secure: true, sameSite: 'Lax' }
    ];
    const result = await service(jar, dir).cookies('import', { cookies, domains: ['qcc.com'] }) as Record<string, any>;
    assert.equal(result.imported, 2);
    assert.deepEqual(result.rejected, [{ domain: '.qcc.com', path: '/', name: '__Host-cross', reason: '__Host- prefix needs Secure, path / and no Domain' }]);
    assert.deepEqual(result.fingerprintBound, ['QCCSESSID']);
    assert.match(result.warnings.join(' '), /QCCSESSID/);
    const everything = JSON.stringify(result) + JSON.stringify(new AuditLog(dir).list(10));
    assert.doesNotMatch(everything, /VALUE-/);
  } finally { removeDir(dir); }
});

test('#87: a refused batch is written cookie by cookie, and reasons come from the cookie rules', async () => {
  const store: JarCookie[] = [];
  const jar = {
    async cookies() { return store; },
    async addCookies(list: JarCookie[]) { if (list.some(c => c.name.startsWith('__Host-') && c.domain.startsWith('.'))) throw new Error('Invalid cookie fields'); store.push(...list); }
  };
  const report = await writeCookies(jar, [
    { name: 'a', domain: 'x.example', path: '/', secure: true } as JarCookie,
    { name: '__Host-b', domain: '.x.example', path: '/', secure: true } as JarCookie
  ]);
  assert.equal(report.applied, 1);
  assert.equal(report.rejected[0].reason, '__Host- prefix needs Secure, path / and no Domain');
  assert.equal(knownRejection({ name: '__Secure-c', domain: 'x', secure: false }), '__Secure- prefix without Secure');
  assert.equal(verifyInjectedCookies([{ name: 'z', domain: 'y.example', path: '/' }], [], new Map([['y.example|/|z', 'refused by the browser']])).rejected[0].reason, 'refused by the browser');
});

test('#87: includeStorage needs a browser as its source and named sites, and says so before anything is imported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-87-storage-'));
  try {
    const jar = chromiumLikeJar();
    await assert.rejects(service(jar, dir).cookies('import', { cookies: [], includeStorage: true }), /Site storage comes with import, fromBrowser or fromCdp, and domains.*Nothing was imported/);
    await assert.rejects(service(jar, dir).cookies('import', { fromCdp: 'http://127.0.0.1:1', includeStorage: true }), /only for the sites named/);
  } finally { removeDir(dir); }
});

/** A DevTools endpoint with one page target, answering DOMStorage calls over a minimal WebSocket. */
async function fakeDevTools(entries: string[][]): Promise<{ endpoint: string; calls: string[]; close: () => Promise<void> }> {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/json/list' ? [
      { type: 'page', url: 'https://www.qcc.com/web/user', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/A` },
      { type: 'page', url: 'https://other.example/', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/B` }
    ] : {}));
  });
  server.on('upgrade', (req, socket: Socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (frame: Buffer) => {
      let at = 0;
      while (at < frame.length) {
        const short = frame[at + 1] & 127, head = short === 126 ? 4 : 2, length = short === 126 ? frame.readUInt16BE(at + 2) : short;
        const mask = frame.subarray(at + head, at + head + 4), body = frame.subarray(at + head + 4, at + head + 4 + length);
        if ((frame[at] & 15) === 8) { socket.end(); return; }
        const message = JSON.parse(Buffer.from(body.map((byte, i) => byte ^ mask[i % 4])).toString()) as { id: number; method: string; params?: { storageId?: { securityOrigin: string } } };
        calls.push(`${message.method}${message.params?.storageId ? ` ${message.params.storageId.securityOrigin}` : ''}`);
        const reply = Buffer.from(JSON.stringify({ id: message.id, result: message.method === 'DOMStorage.getDOMStorageItems' ? { entries } : {} }));
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length < 126 ? reply.length : 126, ...(reply.length < 126 ? [] : [reply.length >> 8, reply.length & 255])]), reply]));
        at += head + 4 + length;
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test('#87: site storage is read from the source\'s open tab of that site with DOMStorage, running no script there', async () => {
  const tools = await fakeDevTools([['token', 'T-123'], ['user', '{"id":1}']]);
  try {
    const { found, skipped } = await readCdpLocalStorage(tools.endpoint, ['qcc.com', 'weibo.com']);
    assert.deepEqual(found, [{ origin: 'https://www.qcc.com', items: [['token', 'T-123'], ['user', '{"id":1}']] }]);
    assert.deepEqual(skipped, [{ domain: 'weibo.com', reason: 'no open tab of this site in the source browser' }]);
    assert.deepEqual(tools.calls, ['DOMStorage.enable', 'DOMStorage.getDOMStorageItems https://www.qcc.com']);
  } finally { await tools.close(); }
});

const browserExe = findEngineExecutable('chromium') ?? findEngineExecutable('chrome');
test('#87: site storage is written through a page Waymark answers itself, so no request reaches the site', { skip: browserExe ? false : 'No Chromium on this host' }, async () => {
  const browser = await chromium.launch({ executablePath: browserExe, headless: true });
  try {
    const context = await browser.newContext();
    const requests: string[] = [];
    context.on('request', request => requests.push(request.url()));
    assert.deepEqual(await writeLocalStorage(context, [{ origin: 'https://www.qcc.com', items: [['token', 'T-123']] }]), [{ origin: 'https://www.qcc.com', keys: 1 }]);
    const page = await context.newPage();
    await page.route('https://www.qcc.com/**', route => route.fulfill({ body: '' }));
    await page.goto('https://www.qcc.com/');
    assert.equal(await page.evaluate(() => localStorage.getItem('token')), 'T-123');
  } finally { await browser.close(); }
});

test('#87: youtube.com, reddit.com and weibo.com have read-only recipes with deterministic verdicts', async () => {
  const answers: Record<string, () => Response> = {};
  const fetchFake = (async (input: string | URL | Request) => (answers[String(input)] ?? (() => new Response('', { status: 404 })))()) as typeof fetch;
  const signedIn = (name: string, domain: string): JarCookie => ({ name, value: 'v', domain, path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' });
  const held = [signedIn('SID', '.youtube.com'), signedIn('reddit_session', '.reddit.com'), signedIn('SUB', '.weibo.cn'), signedIn('SUB', '.weibo.com')];
  const jar = { async cookies() { return held; }, async addCookies() {}, async clearCookies() {} };
  const check = async (site: string) => (await new AuthProbe({ jar: () => jar, fetch: fetchFake, userAgent: async () => 'Mozilla/5.0 Test', restoreInfo: () => undefined }).check({ sites: [site], refresh: true })).sites[0];
  const verdicts = async (site: string, url: string, signedIn: () => Response, signedOut: () => Response) => {
    answers[url] = signedIn; const a = await check(site);
    answers[url] = signedOut; const b = await check(site);
    return [a.state, b.state];
  };
  const json = (body: string) => () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  assert.deepEqual(await verdicts('youtube.com', 'https://www.youtube.com/account', () => new Response('<title>Account</title>', { status: 200 }), () => new Response(null, { status: 303, headers: { location: 'https://accounts.google.com/ServiceLogin?service=youtube' } })), ['logged_in', 'logged_out']);
  assert.deepEqual(await verdicts('reddit.com', 'https://www.reddit.com/api/me.json', json('{"kind": "t2", "data": {"name": "tester"}}'), json('{}')), ['logged_in', 'logged_out']);
  assert.deepEqual(await verdicts('weibo.com', 'https://m.weibo.cn/api/config', json('{"data":{"login":true,"uid":"1"},"ok":1}'), json('{"data":{"login":false},"ok":1}')), ['logged_in', 'logged_out']);
  answers['https://www.reddit.com/api/me.json'] = () => new Response('blocked', { status: 403 });
  assert.equal((await check('reddit.com')).state, 'unknown', 'a refusal of the client is never "signed out"');
  for (const site of ['youtube.com', 'reddit.com', 'weibo.com']) assert.equal(BUILTIN_RECIPES.find(recipe => recipe.site === site)?.verified, false, `${site} is not yet checked against real accounts`);
  const own = { site: 'weibo.cn', probe: { url: 'https://m.weibo.cn/x', loggedIn: { status: 200 }, loggedOut: { status: 401 } } };
  assert.equal(recipeFor([...BUILTIN_RECIPES, own], 'm.weibo.cn'), own, 'an owner recipe for weibo.cn wins over the built-in alias');
  assert.equal(recipeFor(BUILTIN_RECIPES, 'm.weibo.cn')?.site, 'weibo.com');
});

test('#87: auth_status names refused cookies of the snapshot on every call, and the snapshot keeps them', async () => {
  const jar = { async cookies() { return [] as JarCookie[]; }, async addCookies() {}, async clearCookies() {} };
  const restoredAt = Date.parse('2026-12-20T08:00:00Z');
  const rejected = [{ domain: 'app.example', path: '/', name: 'cross', reason: 'SameSite=None without Secure' }];
  const probe = new AuthProbe({ jar: () => jar, builtin: [], restoreInfo: () => ({ restoredAt, restored: 3, snapshot: 'restored', rejected }) });
  for (let i = 0; i < 2; i++) {
    const result = await probe.check({ mode: 'cookies' });
    assert.equal(result.cookieRestore?.rejectedCount, 1);
    assert.deepEqual(result.cookieRestore?.rejected, rejected);
  }
  assert.deepEqual(withHeld('nobody', [{ name: 'a', value: 'v', domain: 'x' }]).cookies.map(c => c.name), ['a']);
  const savedAt = Date.parse('2026-12-19T00:00:00Z'), refused = { name: 'cross', value: 'v2', domain: 'app.example', path: '/' };
  holdRefused('p', { savedAt, cookies: [] }, [{ name: 'ok', value: 'v1', domain: 'app.example', path: '/' }, refused], rejected);
  const next = withHeld('p', [{ name: 'live', value: 'v3', domain: 'app.example', session: true }], savedAt + 86400_000);
  assert.deepEqual(next.cookies.map(c => c.name), ['live', 'cross'], 'the refused cookie stays in the next snapshot');
  assert.equal(next.heldSince, savedAt);
  assert.deepEqual(withHeld('p', [{ ...refused, value: 'new' }], savedAt + 86400_000).cookies.map(c => c.value), ['new'], 'a live cookie replaces the held one');
  assert.deepEqual(withHeld('p', [], savedAt + 31 * 86400_000).cookies, [], 'held for at most 30 days');
});
