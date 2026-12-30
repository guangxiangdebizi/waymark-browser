import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { BrowserContext } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import type { PageSummary } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #410: hygiene ends the service workers that no tab uses. The site itself opens again since 0.40.3. What was left:
// each of them counted as a leak, and after the fourth the profile's browser was closed under whoever worked in it.

const agent: Actor = { agent: 'codex', source: 'declared', session: 'i410', transport: 'mcp-http' };
const FORM = '<title>form</title><textarea></textarea>';
const SHOP = "<title>shop</title><script>navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => { document.title = 'ready'; })</script>";

/** Server mode with the default hygiene settings, one named profile, and as many sites as asked for, each an origin of its own. */
async function shopper(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-410-')), servers: Server[] = [];
  const site = async () => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', req.url?.endsWith('worker.js') ? 'text/javascript' : 'text/html');
      if (req.url === '/slow') { setTimeout(() => res.end('<title>slow</title>'), 2500); return; }
      if (req.url === '/fetches') { res.end(SHOP.replace('/worker.js', '/fetching-worker.js')); return; }
      if (req.url === '/fetching-worker.js') { res.end("self.addEventListener('fetch', event => event.respondWith(fetch(event.request)))"); return; }
      res.end(req.url === '/worker.js' ? "self.addEventListener('fetch', () => undefined)" : req.url === '/form' ? FORM : SHOP);
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const config = { ...loadConfig('server', { quiet: true }), profiles: { shop: {} } };
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 0, restoreWorkspace: false, openHomeOnStartup: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false }, hygiene: { reconcileIntervalMs: 0, createGraceMs: 0 } };
  config.network = { ...config.network, checkEgress: false };
  config.audit = { ...config.audit, directory: join(root, 'audit'), captureScreenshots: false };
  config.taskDirectory = join(root, 'tasks');
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  t.after(async () => { await runtime.close(); for (const server of servers) { server.closeAllConnections(); server.close(); } removeDir(root); });
  const open = async (url: string) => { const { id } = await runAs(agent, () => runtime.tabs('new', undefined, url, { profile: 'shop' })) as PageSummary; return { id, page: await runtime.getPage(id) }; };
  return { runtime, site, open };
}

test('#410: a half-written form outlasts any number of sites with a service worker', { timeout: 120_000 }, async t => {
  const { runtime, site, open } = await shopper(t), home = `${await site()}/form`;
  const draft = await open(home), visits = await open(home), ended: string[] = [];
  await draft.page.fill('textarea', 'half a letter');
  for (let n = 0; n < 5; n++) {
    await runAs(agent, async () => runtime.navigateAction(visits.id, 'url', await site() + '/'));
    await visits.page.waitForFunction(() => document.title === 'ready', undefined, { timeout: 15_000 });
    await runAs(agent, () => runtime.navigateAction(visits.id, 'url', home));
    const report = await runtime.reconcile('on-demand');
    ended.push(...report.orphans.map(orphan => orphan.kind));
    assert.equal(report.recycled, undefined, `after ${n + 1} sites`);
  }
  assert.deepEqual(ended, Array(5).fill('service_worker'), 'each worker is ended');
  assert.equal(draft.page.isClosed(), false);
  assert.equal(await draft.page.inputValue('textarea'), 'half a letter');
});

test('#410: a profile that does leak is recycled once nobody needs its tabs', { timeout: 120_000 }, async t => {
  const { runtime, site, open } = await shopper(t), draft = await open(`${await site()}/form`), { s } = runtime as any;
  const context = await s.profileContexts.get('shop') as BrowserContext;
  await draft.page.fill('textarea', 'half a letter');
  for (let n = 0; n < 4; n++) { const stray = await context.newPage(); s.ops.unregister(s.ids.get(stray), null); s.ids.delete(stray); }
  const first = await runtime.reconcile('on-demand');
  assert.equal(first.orphans.length, 4);
  assert.equal(first.recycled, undefined, 'the letter is not sent yet');
  assert.equal(await draft.page.inputValue('textarea'), 'half a letter');
  await draft.page.fill('textarea', '');
  assert.equal((await runtime.reconcile('on-demand')).recycled, 'shop');
  assert.ok((await runtime.tabs('list') as PageSummary[]).some(tab => tab.id === draft.id), 'its tab is parked, not lost');
});

test('#410: a worker that is just fetching the page of a visit is not ended', { timeout: 120_000 }, async t => {
  const { runtime, site, open } = await shopper(t), home = `${await site()}/form`, shop = await site();
  await open(home);
  const visits = await open(`${shop}/fetches`), went = (url: string) => runAs(agent, () => runtime.navigateAction(visits.id, 'url', url));
  await visits.page.waitForFunction(() => document.title === 'ready', undefined, { timeout: 15_000 });
  await went(home);
  assert.deepEqual((await runtime.reconcile('on-demand')).orphans.map(orphan => orphan.kind), ['service_worker'], 'nobody is on the site');
  const began = Date.now(), visit = went(`${shop}/slow`);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.deepEqual((await runtime.reconcile('on-demand')).orphans, [], 'the worker has a visit to answer');
  await visit;
  assert.equal(await visits.page.title(), 'slow');
  assert.ok(Date.now() - began < 15_000);
});
