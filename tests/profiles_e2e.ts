// The profiles run where a person without a setting has them (#90): an installed Chrome. With the argument `electron`
// they run in the window itself.
// Profiles and proxy routing in the desktop app as `waymark start` runs it (issues #23, #24): Electron started
// directly, runtime in its main process. Two profiles keep separate sign-ins to one site, a page's window.open stays in
// its profile, cookies and site storage stay separate across a restart, proxy rules route by host, a profile's own
// proxy (with a user name) carries its tabs and Waymark's own requests, and a dead proxy is named in the error.
import { desktopEnv } from '../src/app/desktopEnv.js';
import { resolveDesktopUsesElectron } from '../src/app/profileRouter.js';
import { loadConfig } from '../src/config.js';
import { ENGINE_COOKIES, SESSION_COOKIES } from '../src/core/secrets/artifacts.js';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';

const directory = mkdtempSync(join(tmpdir(), 'waymark-profiles-'));
const freePort = async () => {
  const probe = createServer();
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(done => probe.close(() => done()));
  return port;
};
const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { server, port: (server.address() as { port: number }).port };
};
const html = (res: ServerResponse, body: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(`<!doctype html><title>t</title>${body}`); };

function storagePage(who: 'alice' | 'bob' | null): string {
  return `<p id="result">Loading storage</p><script>
    const who = ${JSON.stringify(who)};
    const result = document.getElementById('result');
    if (who !== null) localStorage.setItem('who', who);
    const open = indexedDB.open('profile-test', 1);
    open.onerror = () => { result.textContent = 'storage: ' + open.error; };
    open.onupgradeneeded = () => open.result.createObjectStore('identity');
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('identity', who === null ? 'readonly' : 'readwrite');
      const store = tx.objectStore('identity');
      if (who !== null) store.put(who, 'who');
      const read = store.get('who');
      tx.onabort = () => { result.textContent = 'storage: ' + tx.error; };
      tx.oncomplete = () => {
        result.textContent = 'storage: local=' + (localStorage.getItem('who') ?? 'empty') + ' db=' + (read.result ?? 'empty');
      };
      db.close();
    };
  </script>`;
}

// The site both accounts sign in to: /login?who=X sets a session cookie, /me shows it, /open has a target=_blank link.
const site = await listen((req, res) => {
  const url = new URL(req.url!, 'http://site');
  if (url.pathname === '/login') return html(res, `<p>signed in</p>`, { 'set-cookie': `who=${url.searchParams.get('who')}; Path=/; SameSite=Lax` });
  if (url.pathname === '/open') return html(res, `<a href="/me" target="_blank">open me</a>`);
  if (url.pathname === '/storage') {
    const who = url.searchParams.get('who');
    return html(res, storagePage(who === 'alice' || who === 'bob' ? who : null));
  }
  return html(res, `<p id="me">me=${/who=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? 'nobody'}</p>`);
});
const siteUrl = `http://127.0.0.1:${site.port}`;

// Two HTTP proxies that answer every request themselves and log the address asked for; the second wants a user name, and
// like a gateway that rents out exits it takes the name for the exit: two accounts have the same host and port there.
const seen: string[] = [];
const signed = new Map<string, string>();
const proxy = await listen((req, res) => { seen.push(`open ${req.url}`); html(res, `<p>via proxy ${new URL(req.url!).host}</p>`); });
const basic = (user: string) => `Basic ${Buffer.from(user).toString('base64')}`;
const exits = new Map([[basic('agent:pa:ss'), 'locked'], [basic('second:word'), 'second']]);
const locked = await listen((req, res) => {
  const exit = exits.get(req.headers['proxy-authorization'] ?? '');
  if (!exit) { res.writeHead(407, { 'proxy-authenticate': 'Basic realm="wm"' }); res.end(); return; }
  seen.push(`${exit} ${req.url}`);
  if (req.headers.cookie) signed.set(req.url!, req.headers.cookie);
  if (new URL(req.url!).pathname === '/file.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`file through the ${exit} proxy`); return; }
  html(res, `<p>authorized ${new URL(req.url!).host} over ${exit}</p>`);
});
const deadPort = await freePort();

const port = await freePort();
const config = loadConfig('desktop', { form: './config/electron.json', local: join(directory, 'local.json'), settings: false, quiet: true });
Object.assign(config.server, { port });
config.settingsFile = join(directory, 'settings.json');
config.browser.userDataDir = join(directory, 'profile');
config.browser.ambientMouse.enabled = false;
const engine = process.argv[2];
if (engine) config.browser.engine = engine as typeof config.browser.engine;
config.audit.directory = join(directory, 'audit');
assert.ok(config.network);
config.network.checkEgress = false;
config.profiles = {
  a: { label: 'Account A' },
  b: { label: 'Account B', color: '#2f9e44' },
  locked: { proxy: `http://agent:pa%3Ass@127.0.0.1:${locked.port}` },
  second: { proxy: `http://second:word@127.0.0.1:${locked.port}` },
  dead: { proxy: `http://127.0.0.1:${deadPort}`, isolation: { extraArgs: ['--proxy-bypass-list=<-loopback>'] } }
};
config.proxy = { default: 'direct', rules: [{ match: ['*.wm-proxied.test'], server: `http://127.0.0.1:${proxy.port}` }] };
writeFileSync(join(directory, 'config.json'), JSON.stringify(config));
const base = `http://127.0.0.1:${port}`;

let child: ChildProcess | undefined;
let log = '';
// The copy of the session cookies is sealed. A key file in this folder does that in every session; Windows and a keyring do not (#143).
async function start(): Promise<void> {
  const extra = (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean);
  // The bridge resolves the same fixture as Chromium, without a local DNS entry or a server on the LAN.
  const env = desktopEnv(), mapping = resolve('tests/fixtures/profileLocal.cjs').replaceAll('\\', '/');
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require="${mapping}"`].filter(Boolean).join(' ');
  child = spawn(electronPath as unknown as string, [...extra, '--host-resolver-rules=MAP x.wm-dead.test 127.0.0.1', resolve('dist/app/electron-main.js')], { env: { ...env, WAYMARK_CONFIG: join(directory, 'config.json'), WAYMARK_INPROCESS: '1', WAYMARK_KEY_BACKEND: 'file' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', chunk => { log += chunk; });
  child.stderr!.on('data', chunk => { log += chunk; });
  const started = Date.now();
  for (;;) {
    try { if ((await (await fetch(base + '/api/status')).json()).tabs >= 1) return; } catch { /* starting */ }
    if (Date.now() - started > 60000) throw new Error('Waymark did not start:\n' + log);
    await new Promise(r => setTimeout(r, 200));
  }
}
async function stop(): Promise<void> {
  if (!child) return;
  const exited = new Promise(done => child!.once('exit', done));
  child.kill();
  await Promise.race([exited, new Promise(r => setTimeout(r, 8000))]);
  child = undefined;
}

let id = 0;
async function call(name: string, args: unknown = {}): Promise<any> {
  const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.9-test', 'x-waymark-session': 'profiles' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await response.text();
  const reply = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))!.slice(5));
  const body: string = reply.result.content[0].text;
  const value = JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED')));
  if (reply.result.isError) throw Object.assign(new Error(value.error), { payload: value });
  return value;
}
async function failure(name: string, args: unknown) {
  let reply;
  try { reply = await call(name, args); }
  catch (error) {
    if (error instanceof Error && 'payload' in error) return error.payload as Record<string, unknown>;
    throw error;
  }
  throw new Error(`${name} did not fail: ok=${reply?.ok} code=${reply?.code} closed=${reply?.closed}`);
}
const text = async (page: number) => (await call('read', { page })).text as string;
async function checkStorage(page: number, expected: 'alice' | 'bob' | 'empty', write = false): Promise<void> {
  await call('navigate', { page, url: `${siteUrl}/storage${write ? `?who=${expected}` : ''}` });
  await call('wait', { page, text: 'storage:' });
  const actual = await text(page);
  assert.ok(actual.includes(`storage: local=${expected} db=${expected}`), `Expected ${expected} in both stores; got ${actual}`);
}

try {
  await start();
  const listed = await call('profiles');
  assert.deepEqual(listed.profiles.map((p: { name: string }) => p.name), ['default', 'a', 'b', 'locked', 'second', 'dead']);
  assert.ok(!JSON.stringify(listed).includes('pa:ss') && !JSON.stringify(listed).includes('pa%3Ass'), 'no proxy password in the listing');

  // Two accounts of one site, side by side; default sees neither.
  const tabA = (await call('tabs', { action: 'new', url: `${siteUrl}/login?who=alice`, profile: 'a' })).id;
  const tabB = (await call('tabs', { action: 'new', url: `${siteUrl}/login?who=bob`, profile: 'b' })).id;
  await call('navigate', { page: tabA, url: `${siteUrl}/me` });
  await call('navigate', { page: tabB, url: `${siteUrl}/me` });
  assert.match(await text(tabA), /me=alice/);
  assert.match(await text(tabB), /me=bob/, 'signing in as bob in b did not replace alice in a');
  const plain = (await call('tabs', { action: 'new', url: `${siteUrl}/me` })).id;
  assert.match(await text(plain), /me=nobody/);
  await call('navigate', { page: tabA, action: 'reload' });
  assert.match(await text(tabA), /me=alice/);
  await checkStorage(tabA, 'alice', true);
  await checkStorage(tabB, 'empty');
  await checkStorage(tabB, 'bob', true);
  const stored = Date.now();
  await checkStorage(tabA, 'alice');
  await checkStorage(plain, 'empty');

  // A target=_blank link of a's tab opens in a.
  await call('navigate', { page: tabA, url: `${siteUrl}/open` });
  const snapshot = await call('snapshot', { page: tabA });
  const link = (Object.values(snapshot.refs) as Array<{ ref: string; name: string }>).find(ref => ref.name === 'open me')!;
  const clicked = await call('act', { page: tabA, kind: 'click', ref: link.ref });
  const popup = clicked.opened?.[0]?.id;
  assert.ok(popup, 'the click opened a tab');
  await call('wait', { page: popup, text: 'me=' });
  assert.match(await text(popup), /me=alice/, 'the popup of a profile tab is in that profile');
  const tabs = (await call('tabs', { action: 'list' })).mine;
  assert.equal(tabs.find((t: { id: number }) => t.id === popup).profile, 'a');
  assert.equal(tabs.find((t: { id: number }) => t.id === plain).profile, undefined);
  assert.deepEqual((await call('tabs', { action: 'list', profile: 'b' })).mine.map((t: { id: number }) => t.id), [tabB]);

  const exported = await call('cookies', { action: 'export', profile: 'b', domains: ['127.0.0.1'] });
  assert.deepEqual(exported.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`), ['who=bob']);
  const tabMoved = await failure('navigate', { page: tabA, url: `${siteUrl}/me`, profile: 'b' });
  assert.equal(tabMoved.code, 'USAGE');

  // Proxy rules: *.wm-proxied.test goes through the proxy, everything else (default "direct") does not.
  const proxied = (await call('tabs', { action: 'new', url: 'http://one.wm-proxied.test/hello' })).id;
  assert.match(await text(proxied), /via proxy one\.wm-proxied\.test/);
  const directFailure = await call('tabs', { action: 'new', url: 'http://two.wm-direct.test/' });
  assert.equal(directFailure.closed, true);
  assert.ok(seen.includes('open http://one.wm-proxied.test/hello'));
  assert.ok(!seen.some(line => line.includes('wm-direct')), 'a host no rule matches went direct');

  // A profile's own proxy, with a user name: its tabs, its downloads and its auth_status probes go through it.
  const lockedTab = (await call('tabs', { action: 'new', url: 'http://any.wm-locked.test/page', profile: 'locked' })).id;
  assert.match(await text(lockedTab), /authorized any\.wm-locked\.test over locked/);
  const file = await call('download', { page: lockedTab, url: 'http://files.wm-locked.test/file.txt', inline: true });
  assert.equal(Buffer.from(file.base64, 'base64').toString(), 'file through the locked proxy');
  // A probe only asks a site the profile has cookies for: give the locked profile one (cookies import per profile).
  await call('cookies', { action: 'import', profile: 'locked', cookies: [{ name: 'sid', value: 'x', domain: 'who.wm-locked.test', path: '/' }] });
  const auth = await call('auth_status', { profile: 'locked', sites: ['http://who.wm-locked.test/me'] });
  assert.equal(auth.profile, 'locked');
  assert.ok(seen.includes('locked http://who.wm-locked.test/me'), `the probe went through the profile's proxy: ${seen.join(', ')}`);
  assert.equal(signed.get('http://who.wm-locked.test/me'), 'sid=x', 'and it carried the cookie of that profile');
  // The other account of that gateway leaves by its own name, with its tabs as with what Waymark sends for it.
  const secondTab = (await call('tabs', { action: 'new', url: 'http://any.wm-second.test/page', profile: 'second' })).id;
  assert.match(await text(secondTab), /authorized any\.wm-second\.test over second/);
  const other = await call('download', { page: secondTab, url: 'http://files.wm-second.test/file.txt', inline: true });
  assert.equal(Buffer.from(other.base64, 'base64').toString(), 'file through the second proxy');
  assert.deepEqual(seen.filter(line => line.startsWith('locked') && line.includes('wm-second') || line.startsWith('second') && line.includes('wm-locked')), [], 'nothing of one account went over the exit of the other');
  assert.ok(!log.includes('pa:ss'), 'the proxy password is not logged');

  // A proxy that is down: the error names it, the setting that chose it and the profile.
  const mappedUrl = `http://x.wm-dead.test:${site.port}/me`;
  const dead = await failure('tabs', { action: 'new', url: mappedUrl, profile: 'dead', keepOnError: true });
  assert.equal(dead.code, 'NAVIGATION_FAILED');
  assert.equal(dead.profile, 'dead');
  assert.equal(dead.proxy, `http://127.0.0.1:${deadPort}`);
  assert.equal(dead.via, 'profile proxy');

  // The very same URL must fail before the switch and serve the fixture afterwards. External browsers proxy loopback in
  // this one profile. The window does not, so use the fixture name resolved by its bridge after switching (#510).
  const switchUrl = resolveDesktopUsesElectron(config, 'dead') ? mappedUrl : `${siteUrl}/me`;
  const blocked = await failure('tabs', { action: 'new', url: switchUrl, profile: 'dead', keepOnError: true });
  assert.equal(blocked.code, 'NAVIGATION_FAILED');
  assert.equal(blocked.netError, 'ERR_PROXY_CONNECTION_FAILED');

  const settings = () => JSON.parse(readFileSync(config.settingsFile, 'utf8'));
  const invalid = await fetch(base + '/api/profiles/dead', {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proxy: 'bad://' })
  });
  assert.equal(invalid.status, 400);
  const siblingBefore = await text(tabA);
  const switched = await call('profiles', { action: 'configure', profile: 'dead', proxy: 'direct', geo: 'CN' });
  assert.equal(switched.recycled, true);
  assert.equal(settings().profiles.dead.proxy, 'direct');
  assert.equal(await text(tabA), siblingBefore);
  const direct = await call('tabs', { action: 'new', url: switchUrl, profile: 'dead', keepOnError: true });
  assert.match(await text(direct.id), /me=nobody/);
  const changed = (await call('profiles', { profile: 'dead' })).profiles[0];
  assert.equal(changed.persona.timezone, 'Asia/Shanghai');
  console.log('PROFILE SWITCH PASS: dead proxy to direct, retained sibling and updated timezone');

  // The window comes back with its start page, and with the session cookies of every profile (each keeps its own copy).
  // In a browser of its own as well, which would drop them when it closes (#304).
  // Such a browser is asked for its cookies every ten seconds, and this way to end Waymark leaves no time for a last look:
  // the copy of both accounts has to be there first.
  const copied = (profile: string) => [SESSION_COOKIES, ENGINE_COOKIES].some(file => existsSync(join(config.browser.userDataDir, 'profiles', profile, file)));
  for (const until = Date.now() + 20_000; !(copied('a') && copied('b'));) {
    assert.ok(Date.now() < until, `Waymark kept no copy of the sign-ins of ${copied('a') ? 'b' : 'a'}:\n${log}`);
    await new Promise(r => setTimeout(r, 200));
  }
  // Chromium writes what a page stored to the disk up to five seconds later.
  await new Promise(r => setTimeout(r, Math.max(0, stored + 6000 - Date.now())));
  await stop();
  await start();
  const againA = (await call('tabs', { action: 'new', url: `${siteUrl}/me`, profile: 'a' })).id;
  const againB = (await call('tabs', { action: 'new', url: `${siteUrl}/me`, profile: 'b' })).id;
  assert.match(await text(againA), /me=alice/);
  assert.match(await text(againB), /me=bob/);
  await checkStorage(againA, 'alice');
  await checkStorage(againB, 'bob');
  const againPlain = (await call('tabs', { action: 'new', url: `${siteUrl}/me` })).id;
  await checkStorage(againPlain, 'empty');
  const ledger = readFileSync(join(directory, 'audit', 'events.jsonl'), 'utf8');
  assert.ok(ledger.split('\n').some(line => line.includes('"profile":"b"') && line.includes('"action":"navigate"')), 'the ledger names the profile of a step');
  console.log(`PROFILES E2E PASS (engine ${engine ?? 'as installed'}): separate sign-ins, popup inherits its profile, proxy rules and profile proxy (with sign-in), dead proxy named, session cookies, localStorage and IndexedDB kept apart across restart`);
} finally {
  await stop();
  site.server.close();
  proxy.server.close();
  locked.server.close();
}
