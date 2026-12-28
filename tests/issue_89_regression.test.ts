import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { applyRetention } from '../src/audit/retention.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { cacheSwitches, geckoCachePrefs, keepCachesInLimits } from '../src/browser/engine/cacheLimits.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { rotateLog, writesTo } from '../src/core/logRotation.js';
import { hygieneSettings, type HygieneOptions } from '../src/core/options.js';
import { checkSettings } from '../src/core/settingsCheck.js';
import { cachesIn, leftOut, trimCaches } from '../src/core/state/profileCaches.js';
import type { AppConfig, PageSummary } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #89: caches, pictures, logs and old releases grew without a limit. (Releases: cli/tests/test_release_prune.py.)

const agent: Actor = { agent: 'fixture', session: 's-89', source: 'declared', transport: 'internal', isolation: 'shared-stateless' };
// Removed at the very end: the hooks of a test run in the order they were made, and its browser would still hold the files.
const folders: string[] = [];
after(() => { for (const root of folders) removeDir(root); });
const folder = () => { folders.push(mkdtempSync(join(tmpdir(), 'wm-89-'))); return folders.at(-1)!; };
const put = (file: string, bytes: number, ageMinutes = 0) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes, 1));
  if (ageMinutes) { const at = Date.now() / 1000 - ageMinutes * 60; utimesSync(file, at, at); }
  return file;
};
const limits = (hygiene?: HygieneOptions) => ({ browser: { hygiene } });

/** A Chromium data folder with everything the list talks about, and another Waymark profile inside it. */
function profile(root: string) {
  const at = (path: string, bytes = 1000) => put(join(root, path), bytes);
  at('Default/Preferences'); at('Default/Network/Cookies'); at('Default/IndexedDB/site/LOCK');
  const caches = ['ShaderCache/a', 'Default/Cache/Cache_Data/f_1', 'Default/Code Cache/js/x', 'Default/GPUCache/data_0'].map(path => at(path, 5000));
  const kept = [at('Default/Service Worker/CacheStorage/1/index'), at('Default/Extensions/abc/1.0/Cache/app.js'), at('profiles/Cache/Default/Cache/f_1', 5000), at('engine-chrome/Default/Cache/f_1', 5000)];
  return { caches, kept: [...kept, join(root, 'Default/Preferences'), join(root, 'Default/Network/Cookies'), join(root, 'Default/IndexedDB/site/LOCK')] };
}

test('every Chromium start has a limit for its caches, which a setting changes or lifts', () => {
  assert.deepEqual(cacheSwitches(limits()), [['disk-cache-size', '104857600'], ['media-cache-size', '104857600']]);
  assert.deepEqual(cacheSwitches(limits({ diskCacheBytes: 5_000_000.7 })), [['disk-cache-size', '5000000'], ['media-cache-size', '5000000']]);
  assert.deepEqual([cacheSwitches(limits({ diskCacheBytes: 0 })), geckoCachePrefs(limits({ diskCacheBytes: 0 }))], [[], {}]);
  assert.equal(geckoCachePrefs(limits())['browser.cache.disk.capacity'], 102_400, 'Firefox counts in KB');
  assert.equal(hygieneSettings(limits()).trimCacheOnPark, false);
});

test('the settings are known, so a settings file with them is not reported as mistaken', () => {
  const file = { browser: { hygiene: { diskCacheBytes: 1, trimCacheOnPark: true } }, audit: { maxScreenshotBytes: 1 } };
  assert.deepEqual(checkSettings('wm_config.json', file, 'config'), []);
});

test('one list says what a copy leaves out and what may be deleted', () => {
  assert.ok(leftOut('Default/Cache/Cache_Data/f_000001') && leftOut('engine-chrome\\Default\\Code Cache') && leftOut('Default/IndexedDB/x/LOCK'));
  assert.ok(leftOut('Default/Service Worker/CacheStorage/1/index') && !leftOut('Default/Service Worker/Database/CURRENT'));
  assert.equal(leftOut('Default/Service Worker/CacheStorage', ['cache']), false, "a site's own files are never deleted to make room");
  assert.ok(!leftOut('Default/Network/Cookies') && !leftOut('persona.json') && !leftOut('Default/Cached Theme.pak') && !leftOut('blocklist'));
});

test('only the caches of this browser go: not its data, not what sites keep, not another profile below it', async t => {
  const root = folder(), { caches, kept } = profile(root);
  assert.equal((await cachesIn(root)).length, caches.length);
  const { removed, deleted } = await trimCaches(root);
  await deleted;
  assert.equal(removed.length, caches.length);
  assert.deepEqual(caches.filter(existsSync), []);
  assert.deepEqual(kept.filter(file => !existsSync(file)), []);
  assert.equal(existsSync(join(root, 'waymark-old-caches')), false);
});

test('after a browser closed, a cache far over the limit goes and one in good order stays', async t => {
  const root = folder(), { caches } = profile(root);
  put(join(root, 'Default/Code Cache/js/huge'), 50_000);
  await keepCachesInLimits(limits({ diskCacheBytes: 10_000 }), root);
  assert.deepEqual(caches.filter(existsSync).map(file => file.slice(root.length + 1)).filter(file => /Code Cache/.test(file)), []);
  assert.equal(caches.filter(existsSync).length, caches.length - 1);
  put(join(root, 'Default/Code Cache/js/huge'), 50_000);
  await keepCachesInLimits(limits({ diskCacheBytes: 0 }), root);
  assert.ok(existsSync(join(root, 'Default/Code Cache/js/huge')), '0 leaves it to the browser');
});

test('a link in a profile is not followed', { skip: process.platform === 'win32' }, async t => {
  const root = folder(), outside = folder();
  put(join(outside, 'f_1'), 10);
  mkdirSync(join(root, 'Default'), { recursive: true });
  symlinkSync(outside, join(root, 'Cache'));
  await (await trimCaches(root)).deleted;
  assert.ok(existsSync(join(outside, 'f_1')));
});

async function server(t: TestContext, hygiene: HygieneOptions) {
  const root = mkdtempSync(join(tmpdir(), 'wm-89-'));
  const site = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>x</title><p>hello'); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const config = { ...loadConfig('server', { quiet: true }), profiles: { shop: {} } };
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 20, restoreWorkspace: false, openHomeOnStartup: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false }, hygiene: { reconcileIntervalMs: 0, ...hygiene } };
  config.audit = { ...config.audit, directory: join(root, 'audit'), captureScreenshots: false };
  config.network = { ...config.network, checkEgress: false };
  config.taskDirectory = join(root, 'tasks');
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  t.after(async () => {
    try { await runtime.close(); } finally { site.closeAllConnections(); site.close(); }
    removeDir(root);
  });
  const open = () => runAs(agent, () => runtime.tabs('new', undefined, `http://127.0.0.1:${(site.address() as { port: number }).port}/`, { profile: 'shop' })) as Promise<PageSummary>;
  /** The data folder of the profile's browser, wherever this mode puts it. */
  const data = () => ['profile/profiles/shop/engine-chromium', 'profile/profiles/shop'].map(path => join(root, path)).find(path => existsSync(join(path, 'Default')))!;
  return { root, runtime, open, data };
}

test('a real browser starts with the limit, and parking with trimCacheOnPark empties its caches and keeps the tab', { timeout: 90_000 }, async t => {
  const f = await server(t, { diskCacheBytes: 7_000_000, trimCacheOnPark: true });
  const tab = await f.open();
  if (process.platform === 'linux') {
    const args = readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).map(pid => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return []; } }).find(list => list.includes(`--user-data-dir=${f.data()}`))!;
    assert.ok(args.includes('--disk-cache-size=7000000') && args.includes('--media-cache-size=7000000'));
  }
  const cache = put(join(f.data(), 'Default/Cache/Cache_Data/f_1'), 100);
  await runAs(agent, () => f.runtime.parkProfile('shop'));
  assert.equal(existsSync(cache), false);
  assert.ok(existsSync(join(f.data(), 'Default/Local Storage')));
  assert.ok(f.runtime.audit.list(50).some(event => (event.detail as { stage?: string } | undefined)?.stage === 'trim_cache'));
  assert.match(JSON.stringify(await runAs(agent, () => f.runtime.read(tab.id))), /hello/, 'the parked tab comes back');
});

test('by default a close keeps the caches, and empties one that grew far over the limit before there was one', { timeout: 90_000 }, async t => {
  const f = await server(t, { diskCacheBytes: 7_000_000 });
  await f.open();
  const cache = put(join(f.data(), 'Default/Cache/Cache_Data/old'), 100), scripts = put(join(f.data(), 'Default/Code Cache/js/old'), 15_000_000);
  await runAs(agent, () => f.runtime.parkProfile('shop'));
  assert.deepEqual([existsSync(cache), existsSync(scripts)], [true, false]);
});

const retention = (audit: AuditLog) => audit.list(20, event => event.action === 'audit.retention').map(event => event.detail as Record<string, unknown>);
const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(done()); };

test('pictures over the budget go oldest first, and the ledger says how many and which setting did it', async t => {
  const root = folder(), audit = new AuditLog(root);
  for (let n = 0; n < 10; n++) put(join(root, 'screens', `picture-${n}.jpg`), 1000, 100 - n);
  await applyRetention(audit, { audit: { directory: root, captureScreenshots: true, maxScreenshotBytes: 4500 } } as AppConfig);
  await until(() => retention(audit).length > 0);
  assert.deepEqual(readdirSync(join(root, 'screens')).sort(), [6, 7, 8, 9].map(n => `picture-${n}.jpg`));
  const [entry] = retention(audit);
  assert.deepEqual({ ...entry, oldestKept: undefined }, { folder: 'screens', removed: 6, freedBytes: 6000, setting: 'audit.maxScreenshotBytes', limit: 4500, oldestKept: undefined });
  assert.ok(Math.abs(Date.parse(String(entry.oldestKept)) - statSync(join(root, 'screens/picture-6.jpg')).mtimeMs) < 2);
  await audit.flush();
  assert.match(readFileSync(join(root, 'events.jsonl'), 'utf8'), /audit\.retention/);
});

test('the budget is generous by default: nothing goes, and nothing is written', async t => {
  const root = folder(), audit = new AuditLog(root);
  for (let n = 0; n < 5; n++) put(join(root, 'screens', `picture-${n}.jpg`), 1000, 100 - n);
  await applyRetention(audit, { audit: { directory: root, captureScreenshots: true } } as AppConfig);
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([readdirSync(join(root, 'screens')).length, retention(audit)], [5, []]);
});

test('the budget also holds while Waymark runs, for pictures of both kinds', async t => {
  const root = folder(), audit = new AuditLog(root, { maxScreenshotBytes: 100_000 });
  for (let n = 0; n < 40; n++) {
    if (n % 2) audit.saveScreenshot(`picture-${n}`, Buffer.alloc(10_000), 'png'); else audit.saveScreenshotAsync(`picture-${n}`, Buffer.alloc(10_000));
    await new Promise(r => setTimeout(r, 5));
  }
  await audit.flush();
  await until(() => retention(audit).length > 0);
  const bytes = () => readdirSync(join(root, 'screens')).filter(name => !name.startsWith('.')).length * 10_000;
  await until(() => bytes() <= 130_000);
  assert.ok(existsSync(join(root, 'screens/picture-39.png')), 'the newest is there');
});

test('pictures past their days are named in the ledger too', async t => {
  const root = folder(), audit = new AuditLog(root);
  put(join(root, 'screens/picture-old.jpg'), 10, 20 * 24 * 60);
  await applyRetention(audit, { audit: { directory: root, captureScreenshots: true } } as AppConfig);
  assert.deepEqual(retention(audit), [{ folder: 'screens', removed: 1, setting: 'audit.screenshotRetentionDays', limit: 14 }]);
});

test('a log over its limit moves on, with three older ones, and is itself emptied', t => {
  const file = join(folder(), 'app.log');
  for (const round of ['a', 'b', 'c', 'd', 'e']) { appendFileSync(file, round.repeat(100)); assert.equal(rotateLog(file, 100), true); }
  assert.deepEqual([1, 2, 3].map(n => readFileSync(`${file}.${n}`, 'utf8')[0]), ['e', 'd', 'c']);
  assert.deepEqual([statSync(file).size, existsSync(`${file}.4`)], [0, false]);
  appendFileSync(file, 'x');
  assert.equal(rotateLog(file, 100), false, 'below the limit nothing moves');
});

test('an app that writes to the log empties it and goes on writing at its start', { skip: process.platform === 'win32' }, async t => {
  const file = join(folder(), 'app.log');
  put(file, 10 * 1024 * 1024);
  const log = openSync(file, 'a');
  const code = "import { keepLogInLimits } from './src/core/logRotation.ts'; console.log('before'); console.log(keepLogInLimits() ? 'kept' : 'not mine');";
  const run = (env: NodeJS.ProcessEnv) => new Promise<void>(done => { spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['ignore', log, log], env: { ...process.env, ...env } }).once('exit', () => done()); });
  await run({ WAYMARK_LOG_FILE: file });
  assert.equal(readFileSync(file, 'utf8'), 'kept\n');
  assert.ok(readFileSync(`${file}.1`, 'utf8').endsWith('before\n'));
  const other = put(join(dirname(file), 'other.log'), 10 * 1024 * 1024);
  await run({ WAYMARK_LOG_FILE: other });
  assert.equal(statSync(other).size, 10 * 1024 * 1024, "another instance's log is left alone");
  assert.equal(writesTo(other, log), false);
  closeSync(log);
});
