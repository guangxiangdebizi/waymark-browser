import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { discoverSources } from '../src/browser/cookies/browserDiscovery.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { profileDataDir, replaceProfiles } from '../src/profiles.js';
import { chromeServer } from './fixtures/chromeServer.js';
import { removeDir } from './fixtures/removeDir.js';

/**
 * #87 with two real Chromes. This computer's own browser profiles are never looked at: for these tests the folder where
 * installed browsers keep them is a temporary one, and the "installed Chrome" in it was made here.
 */
const chrome = findEngineExecutable('chrome'), skip = chrome ? false : 'no Chrome here';
const root = mkdtempSync(join(tmpdir(), 'wm-87c-')), was = { LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME };
Object.assign(process.env, { LOCALAPPDATA: root, HOME: root });
const userData = join(root, ...process.platform === 'win32' ? ['Google', 'Chrome', 'User Data'] : process.platform === 'darwin' ? ['Library', 'Application Support', 'Google', 'Chrome'] : ['.config', 'google-chrome']), source = join(userData, 'Default');
const SECRET = 'v4lue-nobody-may-log';
let waymark: Awaited<ReturnType<typeof chromeServer>>, client: Client;

const blank = async (page: Page, address: string) => { await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<title>${new URL(route.request().url()).hostname}</title>` })); await page.goto(address); };
/** As text, because esbuild gives the functions inside names with a helper that the page does not have. */
const inPage = <T>(page: Page, work: (given: string) => Promise<T>) => page.evaluate(`(globalThis.__name = value => value, (${work})(${JSON.stringify(SECRET)}))`) as Promise<T>;
/** The databases of the source: what a site may store, and more than one answer's worth of it. */
const fill = async (secret: string) => {
  localStorage.setItem('token', secret); localStorage.setItem('名', '值'); sessionStorage.setItem('step', secret);
  const wait = <T>(request: IDBRequest<T>) => new Promise<T>((ok, no) => { request.onsuccess = () => ok(request.result); request.onerror = () => no(request.error); });
  const opening = indexedDB.open('auth', 7);
  opening.onupgradeneeded = () => { const { result: db } = opening; db.createObjectStore('users', { keyPath: 'id' }).createIndex('by', ['org', 'name'], { unique: true }); db.createObjectStore('loose', { autoIncrement: true }); db.createObjectStore('empty'); };
  const db = await wait(opening), shared = { deep: [1, , 3] }, ring: Record<string, unknown> = { shared, again: shared };
  ring.self = ring;
  const closed = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), open = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
  const tx = db.transaction(['users', 'loose'], 'readwrite'), users = tx.objectStore('users'), loose = tx.objectStore('loose');
  for (let id = 0; id < 900; id++) users.put({ id, org: 'o', name: `n${id}`, token: secret, pad: 'x'.repeat(id % 3 ? 10 : 20_000) });
  loose.put({ when: new Date(5), nan: NaN, minus: -0, none: undefined, big: 10n ** 30n, re: /a\/b/gi, map: new Map<unknown, unknown>([['k', new Set([1])]]), view: new Uint16Array([1, 2, 65535]).subarray(1), blob: new Blob(['hé'], { type: 'text/x' }), file: new File(['f'], 'n.txt', { lastModified: 9 }), ring }, 'key');
  loose.put({ open }, [1, new Date(3), 'z']);
  loose.put({ closed }, -5);
  await new Promise((ok, no) => { tx.oncomplete = ok; tx.onabort = () => no(tx.error); });
  db.close();
};
const inspect = async () => {
  const wait = <T>(request: IDBRequest<T>) => new Promise<T>((ok, no) => { request.onsuccess = () => ok(request.result); request.onerror = () => no(request.error); });
  if (!(await indexedDB.databases()).some(({ name }) => name === 'auth')) return { local: { ...localStorage }, session: { ...sessionStorage }, databases: (await indexedDB.databases()).map(({ name }) => name) };
  const db = await wait(indexedDB.open('auth')), tx = db.transaction([...db.objectStoreNames]), users = tx.objectStore('users'), loose = tx.objectStore('loose'), { unique } = users.index('by'), { autoIncrement: auto } = loose;
  const [count, one, x, k, keys] = await Promise.all([wait(users.count()), wait(users.index('by').get(['o', 'n899'])), wait(loose.get('key')), wait(loose.get([1, new Date(3), 'z'])), wait(loose.getAllKeys())]);
  const found = { local: { ...localStorage }, session: { ...sessionStorage }, databases: (await indexedDB.databases()).map(({ name }) => name), version: db.version, unique, auto, stores: [...db.objectStoreNames], count, one: one?.token,
    x: x && { when: x.when.getTime(), nan: Number.isNaN(x.nan), minus: Object.is(x.minus, -0), none: 'none' in x && x.none === undefined, big: String(x.big), re: String(x.re), map: [...x.map.get('k')], view: [...x.view], offset: x.view.byteOffset, blob: await x.blob.text(), type: x.blob.type, file: [x.file.name, x.file.lastModified], self: x.ring.self === x.ring, shared: x.ring.shared === x.ring.again, hole: 1 in x.ring.shared.deep, length: x.ring.shared.deep.length },
    key: k && (await crypto.subtle.sign('HMAC', k.open, new Uint8Array(1))).byteLength, keys: keys.length };
  db.close();
  return found;
};

before(async () => {
  if (skip) return;
  // Chrome takes no DevTools on the folder it is installed for, so this one is made beside it and moved there.
  const made = join(root, 'made-here');
  const context = await chromium.launchPersistentContext(made, { executablePath: chrome, headless: true });
  for (const site of ['https://shop.example', 'https://other.example']) { const page = await context.newPage(); await blank(page, `${site}/start`); await inPage(page, fill); }
  await new Promise(done => setTimeout(done, 5500)); // Local Storage reaches the disk some seconds later.
  await context.close();
  mkdirSync(join(userData, '..'), { recursive: true });
  rmSync(userData, { recursive: true, force: true }); // On Linux its crash reports go there whatever folder it has.
  renameSync(made, userData);
  const link = (name: string, url: string) => ({ type: 'url', name, url, id: '9', guid: '11111111-1111-4111-8111-111111111111', date_added: '13400000000000000' });
  writeFileSync(join(source, 'Bookmarks'), JSON.stringify({ version: 1, roots: { bookmark_bar: { type: 'folder', name: 'Bar', id: '1', children: [link('Shop', 'https://shop.example/start'), link('Run', 'javascript:alert(1)')] } } }));
  for (const name of ['Login Data', 'Extension State/000003.log']) { mkdirSync(join(source, name, '..'), { recursive: true }); writeFileSync(join(source, name), 'MUST-STAY'); }
  writeFileSync(join(source, 'Preferences'), readFileSync(join(source, 'Preferences'), 'utf8').replace(/^\{/, '{"mark":"MUST-STAY",'));
  waymark = await chromeServer({ '/': '<title>start</title>' });
  replaceProfiles(waymark.config, { work: { engine: 'chrome' }, linked: { engine: 'chrome' } });
  client = new Client({ name: 'codex', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${waymark.base}/mcp`)));
});
after(async () => {
  await client?.close(); await waymark?.close();
  for (const [name, value] of Object.entries(was)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  removeDir(root);
});

const call = async (name: string, args: Record<string, unknown>) => {
  const { content } = await client.callTool({ name, arguments: args }, undefined, { timeout: 100_000 }) as { content: Array<{ text?: string }> }, text = content.map(({ text = '' }) => text).join('');
  assert.match(text, /\{/, text);
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, any>;
};
const files = (at: string): string[] => (readdirSync(at, { recursive: true }) as string[]).filter(name => statSync(join(at, name), { throwIfNoEntry: false })?.isFile());
/** Without the crash reports: any Chrome on Linux puts its own there, whatever folder it has. */
const state = () => JSON.stringify(files(userData).filter(name => !name.startsWith('Crash Reports')).sort().map(name => [name, statSync(join(userData, name)).mtimeMs, createHash('sha256').update(readFileSync(join(userData, name))).digest('hex')]));
const leftovers = () => readdirSync(tmpdir()).filter(name => name.startsWith(`waymark-import-${process.pid}-`));
const folderOf = (profile: string) => join(profileDataDir(waymark.config, profile), 'engine-chrome', 'Default');
const contextOf = (profile: string): BrowserContext | undefined => runtimeStateOf<RuntimeState>(waymark.runtime)!.externalEngines.contextIfOpen(profile);

test('#87: site storage, bookmarks and history of an installed Chrome reach a profile; the source stays as it is and nothing else comes along', { skip, timeout: 170_000 }, async () => {
  assert.deepEqual(discoverSources().map(({ browser, profile, locked }) => [browser, profile, locked]), [['chrome', 'Default', false]], 'the one made here');
  const before = state();
  // A profile that has been used has a history that visits can be added to.
  await call('navigate', { url: `${waymark.site}/`, profile: 'work', newTab: true });
  const busy = await call('cookies', { action: 'import', fromBrowser: 'chrome', profile: 'work', parts: ['bookmarks'] });
  assert.match(busy.bookmarks.skipped, /the browser of profile work runs.*"action":"park","profile":"work"/);
  await call('profiles', { action: 'park', profile: 'work' });

  const got = await call('cookies', { action: 'import', fromBrowser: 'chrome', domains: ['shop.example'], profile: 'work', parts: ['storage', 'bookmarks', 'history'] });
  assert.deepEqual([got.bookmarks.added, got.bookmarks.left, got.history], [1, 1, { pages: 1, visits: 1 }], JSON.stringify(got));
  assert.deepEqual(got.storage.skipped, []);
  const [site] = got.storage.origins;
  assert.deepEqual([got.storage.origins.length, site.origin, site.keys, site.databases, site.session.keys], [1, 'https://shop.example', 2, [{ name: 'auth', records: 902, left: { 'a key that may not leave its browser': 1 } }], 1]);
  assert.equal(got.imported, undefined, 'cookies were not asked for');
  assert.equal(state(), before, 'the source is as it was, to the time of each file');

  // In the tab that is left open the site finds everything, also what belongs to a tab.
  const page = waymark.runtime.livePage(site.session.page);
  await blank(page, 'https://shop.example/account');
  assert.deepEqual(await inPage(page, inspect), { local: { token: SECRET, 名: '值' }, session: { step: SECRET }, databases: ['auth'], version: 7, unique: true, auto: true, stores: ['empty', 'loose', 'users'], count: 900, one: SECRET,
    x: { when: 5, nan: true, minus: true, none: true, big: `1${'0'.repeat(30)}`, re: '/a\\/b/gi', map: [1], view: [2, 65535], offset: 2, blob: 'hé', type: 'text/x', file: ['n.txt', 9], self: true, shared: true, hole: false, length: 3 }, key: 32, keys: 2 });

  const open = await call('cookies', { action: 'import', fromBrowser: 'chrome', domains: ['shop.example'], profile: 'work', parts: ['storage'] });
  assert.match(open.storage.skipped[0].reason, new RegExp(`open in page ${site.session.page} of this profile`));

  // The browser itself takes the merged files.
  await call('tabs', { action: 'close', page: site.session.page });
  await call('profiles', { action: 'park', profile: 'work' });
  const own = await chromium.launchPersistentContext(join(folderOf('work'), '..'), { executablePath: chrome, headless: true });
  try {
    const list = await own.newPage();
    await list.goto('chrome://bookmarks/');
    const tree = await list.evaluate(() => (globalThis as any).chrome.bookmarks.getTree());
    assert.match(JSON.stringify(tree), /"title":"Google Chrome — Default"/);
    assert.match(JSON.stringify(tree), /https:\/\/shop\.example\/start/);
    assert.doesNotMatch(JSON.stringify(tree), /javascript:/);
    await list.goto('chrome://history/');
  } finally { await own.close(); }
  const history = new DatabaseSync(join(folderOf('work'), 'History'), { readOnly: true });
  assert.deepEqual(history.prepare("SELECT u.url, u.title, count(*) AS visits FROM urls u JOIN visits v ON v.url = u.id WHERE u.url LIKE '%.example/start' GROUP BY u.id").all().map(row => Object.values(row as object)), [['https://shop.example/start', 'shop.example', 1]], 'and Chrome kept it');
  history.close();

  for (const name of files(join(folderOf('work'), '..'))) assert.equal(readFileSync(join(folderOf('work'), '..', name)).includes('MUST-STAY'), false, name);
  assert.doesNotMatch(JSON.stringify(got), new RegExp(SECRET));
  for (const name of files(waymark.config.audit.directory).filter(name => /\.(jsonl|log|json)$/.test(name))) assert.equal(readFileSync(join(waymark.config.audit.directory, name), 'utf8').includes(SECRET), false, name);
  assert.deepEqual(leftovers(), [], 'the copies are gone');
});

test('#87: what a site has in the profile is put back when the import of its storage breaks off', { skip, timeout: 170_000 }, async () => {
  await call('navigate', { url: `${waymark.site}/`, profile: 'linked', newTab: true });
  const context = contextOf('linked')!, page = await context.newPage();
  await blank(page, 'https://shop.example/');
  await page.evaluate(async () => {
    localStorage.setItem('mine', '1');
    await new Promise<void>(done => { const opening = indexedDB.open('auth', 1); opening.onupgradeneeded = () => opening.result.createObjectStore('own').put('kept', 'k'); opening.onsuccess = () => { opening.result.close(); done(); }; });
    // The site may store 5 MB of texts: with this there is no room for the token any more.
    localStorage.setItem('full', 'x'.repeat(5 * 1024 * 1024 - 30));
  });
  await page.close();
  const got = await call('cookies', { action: 'import', fromBrowser: 'chrome', domains: ['shop.example'], profile: 'linked', parts: ['storage'] });
  assert.deepEqual(got.storage.origins, []);
  assert.match(got.storage.skipped[0].reason, /quota.*Its storage in this profile is as it was/i);
  const again = await context.newPage();
  await blank(again, 'https://shop.example/');
  assert.deepEqual(await again.evaluate(async () => ({ keys: Object.keys(localStorage).sort(), kept: await new Promise(done => { const opening = indexedDB.open('auth'); opening.onsuccess = () => { const { result: db } = opening, asked = db.transaction('own').objectStore('own').get('k'); asked.onsuccess = () => { done([db.version, asked.result]); db.close(); }; }; }) })), { keys: ['full', 'mine'], kept: [1, 'kept'] });
  await again.close();
});

test('#87: a link in the source is not followed, and the rest still comes', { skip, timeout: 120_000 }, async () => {
  const outside = join(root, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'id_rsa'), 'TRAP');
  symlinkSync(outside, join(source, 'IndexedDB', 'https_trap.example_0.indexeddb.leveldb'), 'junction');
  const got = await call('cookies', { action: 'import', fromBrowser: 'chrome', domains: ['trap.example', 'other.example'], profile: 'linked', parts: ['storage'] });
  assert.deepEqual([got.storage.skipped.length, got.storage.skipped[0].domain], [1, 'https://trap.example']);
  assert.match(got.storage.skipped[0].reason, /IndexedDB: .*is a link to another place/);
  assert.deepEqual(got.storage.origins.map((item: { origin: string; keys: number; databases: Array<{ records: number }> }) => [item.origin, item.keys, item.databases[0].records]), [['https://other.example', 2, 902]]);
  assert.equal(existsSync(join(outside, 'id_rsa')), true);
  await call('tabs', { action: 'close', page: got.storage.origins[0].session.page });
  // Cookies that cannot be read (no Python, no key, or there are none) do not take the rest with them.
  const both = await call('cookies', { action: 'import', fromBrowser: 'chrome', domains: ['other.example'], profile: 'linked', includeStorage: true });
  assert.deepEqual([both.from, typeof both.imported, both.storage.origins[0].keys], ['browser', 'number', 2], JSON.stringify(both));
});

test('#87: site storage wants the sites by name, and parts are named', { skip }, async () => {
  assert.match((await call('cookies', { action: 'import', fromBrowser: 'chrome', parts: ['storage'] })).error, /only for the sites named. Nothing was imported/);
  assert.match((await call('cookies', { action: 'import', fromCdp: 'http://127.0.0.1:1', domains: ['a.example'], parts: ['history'] })).error, /parts goes with import fromBrowser/);
});
