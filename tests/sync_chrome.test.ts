import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { liveBrowsers } from '../src/browser/engine/attachedBrowser.js';
import { EXIT_MS } from '../src/browser/engine/ownedProcess.js';
import { syncServiceOf } from '../src/sync/service.js';
import { chromeServer } from './fixtures/chromeServer.js';
import { filesWith } from './fixtures/secretStores.js';
import { eventually } from './fixtures/waymarkServer.js';

/**
 * #123 with two whole Waymarks and real browsers: what a person does on one computer goes on at the other one, through
 * a folder both see. The two share this machine and nothing else: data, profiles and keys are apart.
 */
process.env.WAYMARK_KEY_BACKEND = 'file';
const root = mkdtempSync(join(tmpdir(), 'waymark-sync-chrome-')), cloud = join(root, 'cloud'), PASSPHRASE = 'correct horse battery';
mkdirSync(cloud);
const PAGE = `<!doctype html><title>shop</title><p id=who></p><p id=cart></p><script>
  const db = () => new Promise((yes, no) => { const open = indexedDB.open('cart', 1); open.onupgradeneeded = () => open.result.createObjectStore('items'); open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error); });
  window.put = async (items, theme) => { localStorage.setItem('theme', theme); const at = (await db()).transaction('items', 'readwrite'); at.objectStore('items').put(items, 'all'); await new Promise(done => { at.oncomplete = done; }); };
  window.look = async () => { const request = (await db()).transaction('items').objectStore('items').get('all'); await new Promise(done => { request.onsuccess = done; }); return { items: request.result, theme: localStorage.getItem('theme') }; };
</script>`;
let site: Server, address = '', a: Awaited<ReturnType<typeof chromeServer>>, b: typeof a;
type Side = typeof a;

before(async () => {
  site = createServer((req, res) => {
    const { pathname } = new URL(req.url!, 'http://x'), signedIn = /(?:^|; )sid=ok/.test(req.headers.cookie ?? '');
    if (pathname === '/login') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['sid=ok; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax', 'tab=only-this-session; Path=/'] }).end(PAGE); return; }
    if (pathname === '/me') { res.writeHead(200, { 'content-type': 'text/plain' }).end(`${signedIn ? 'signed in' : 'signed out'}${/tab=only/.test(req.headers.cookie ?? '') ? ', same session' : ''}`); return; }
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  address = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  [a, b] = await Promise.all([chromeServer({}), chromeServer({})]);
});
after(async () => { await Promise.all([a, b].map(side => side?.close())); site.closeAllConnections(); site.close(); });

const api = async (side: Side, path: string, body?: unknown, headers: Record<string, string> = { 'x-waymark-local-settings': 'cli' }) => {
  const response = await fetch(`${side.base}/api/${path}`, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const open = async (side: Side, path: string): Promise<number> => { const { id } = await runAs(LOCAL_UI_ACTOR, () => side.runtime.tabs('new', undefined, address + path, { profile: 'shop' })) as { id: number }; return id; };
const inPage = <T>(side: Side, id: number, code: string) => side.runtime.livePage(id).evaluate(code) as Promise<T>;
const liveOf = (side: Side) => liveBrowsers().find(live => live.config === side.config && live.profile === 'shop');
/** Its tabs, and then the browser: closed by Waymark, or by a person at its own window, whom Waymark cannot ask first. */
const closeAll = async (side: Side, by: 'waymark' | 'person' = 'waymark') => {
  const live = liveOf(side)!, tabs = await side.runtime.tabs('list') as Array<{ id: number; profile?: string }>;
  for (const { id } of tabs.filter(({ profile }) => profile === 'shop')) await runAs(LOCAL_UI_ACTOR, () => side.runtime.tabs('close', id));
  if (by === 'waymark') await live.context.close();
  else await live.browser.newBrowserCDPSession().then(session => session.send('Browser.close')).catch(() => undefined);
  await eventually(() => !liveOf(side), 'the browser gone');
};
const statusOf = async (side: Side) => (await api(side, 'sync?refresh=1')).body.profiles[0];

test('#123 a sign-in, a session, Local Storage and IndexedDB go on at the other computer; the passphrase is given once', { timeout: 120_000 }, async t => {
  assert.equal((await api(a, 'profiles', { name: 'shop' })).status, 200);
  assert.equal((await api(a, 'sync/shop/enable', { settings: { folder: cloud }, passphrase: 'too short' })).body.code, 'USAGE');
  assert.equal((await api(a, 'sync/shop/enable', { settings: { folder: cloud }, passphrase: PASSPHRASE }, {})).status, 403, 'not without the mark of a person');
  assert.equal((await api(a, 'sync/shop/enable', { settings: { folder: cloud }, passphrase: PASSPHRASE }, { 'x-waymark-local-settings': 'cli', 'x-waymark-agent': 'codex', 'x-waymark-agent-source': 'env' })).status, 403, 'and not from the shell of an agent');
  const on = await api(a, 'sync/shop/enable', { settings: { folder: cloud }, passphrase: PASSPHRASE });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.state, 'synced');

  const tab = await open(a, '/login');
  await inPage(a, tab, `put(${JSON.stringify(['lamp', 'chair'])}, 'dark')`);
  assert.equal((await statusOf(a)).state, 'open');

  // The other computer: what is in the folder, and one of them.
  const offered = await api(b, 'sync/offered', { settings: { folder: cloud }, passphrase: PASSPHRASE });
  assert.deepEqual(offered.body.profiles.map(({ profile, here }: { profile: string; here: boolean }) => [profile, here]), [['shop', false]]);
  const joined = await api(b, 'sync/shop/enable', { settings: { folder: cloud }, passphrase: PASSPHRASE });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal(joined.body.state, 'in-use');
  const refused = await api(b, 'profiles/shop/open-tab', { url: `${address}/me` });
  assert.deepEqual([refused.status, refused.body.code], [409, 'PROFILE_SYNC_LOCKED'], JSON.stringify(refused.body));

  await closeAll(a);
  assert.equal((await statusOf(a)).state, 'synced');
  const there = await open(b, '/me');
  assert.equal(await inPage(b, there, 'document.body.innerText'), 'signed in, same session');
  const shop = await open(b, '/shop');
  assert.deepEqual(await inPage(b, shop, 'look()'), { items: ['lamp', 'chair'], theme: 'dark' });
  await inPage(b, shop, `put(['lamp'], 'light')`);
  await api(b, 'sync?refresh=1');
  await closeAll(b, 'person');
  await eventually(async () => (await statusOf(b)).state === 'synced', 'the version sent', EXIT_MS);

  // And back again, with what changed there.
  const back = await open(a, '/shop');
  assert.deepEqual(await inPage(a, back, 'look()'), { items: ['lamp'], theme: 'light' });
  // What Cloudflare says of the line is noted at each start where it answers in time, and is about the line and not the device.
  const [persona, other] = [a, b].map(side => {
    const { updatedAt: _when, geo: { said: _heard, by: _who, ...geo }, ...rest } = JSON.parse(readFileSync(join(side.config.browser.userDataDir, 'profiles', 'shop', 'persona.json'), 'utf8'));
    return { ...rest, geo };
  });
  assert.deepEqual(persona, other, 'the same device on both');
  await closeAll(a);
  assert.deepEqual(filesWith(cloud, ['lamp', 'only-this-session', PASSPHRASE, '127.0.0.1']), []);
  assert.deepEqual([a, b].flatMap(side => filesWith(join(side.config.settingsFile, '..'), [PASSPHRASE])), [], 'the passphrase is nowhere in plain text');
  const { versions } = await statusOf(a);
  t.diagnostic(`versions: ${versions.length}; ${versions.map((version: { bytes: number }) => version.bytes).join(', ')} bytes`);
});

test('#123 a browser that is killed: nothing is sent, and a person says which copy counts', { timeout: 120_000 }, async () => {
  const tab = await open(a, '/shop');
  await inPage(a, tab, `put(['half an order'], 'dark')`);
  const before = (await statusOf(a)).versions[0].id;
  const live = liveOf(a)!;
  process.kill(live.proc.pid!, 'SIGKILL');
  const status = await eventually(async () => { const now = await statusOf(a); return now.state === 'review' && now; }, 'the question', EXIT_MS);
  assert.equal(status.versions[0].id, before, 'the storage has what it had');
  assert.equal((await api(b, 'profiles/shop/open-tab', { url: `${address}/me` })).body.code, 'PROFILE_SYNC_LOCKED');
  const mcp = await syncServiceOf(a.config)!.statusOf('shop');
  assert.ok(mcp?.needsPerson);
  const { runtime } = a;
  await Promise.allSettled([...(await runtime.tabs('list') as Array<{ id: number; profile?: string }>)].filter(({ profile }) => profile === 'shop').map(({ id }) => runAs(LOCAL_UI_ACTOR, () => runtime.tabs('close', id))));
  const decided = await api(a, 'sync/shop/resolve', { keep: 'there' });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal(decided.body.state, 'synced');
  const again = await open(b, '/shop');
  assert.deepEqual(await inPage(b, again, 'look()'), { items: ['lamp'], theme: 'light' });
  assert.equal(await inPage(b, await open(b, '/me'), 'document.body.innerText'), 'signed in, same session');
  await closeAll(b);
});

test('#123 sync turned off: the profile stays signed in here, and the storage keeps its versions', { timeout: 120_000 }, async () => {
  await api(a, 'sync?refresh=1');
  const off = await api(a, 'sync/shop/disable', {});
  assert.deepEqual(off.body, { profile: 'shop', off: true, told: true });
  assert.deepEqual((await api(a, 'sync')).body.profiles, []);
  assert.deepEqual((await api(a, 'sync')).body.places, [], 'and its passphrase is forgotten with the last profile');
  assert.equal(await inPage(a, await open(a, '/me'), 'document.body.innerText'), 'signed in, same session');
  await closeAll(a);
  assert.equal((await statusOf(b)).state, 'synced');
});
