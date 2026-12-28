import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { BrowserContext, Page } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { attachHealthApi } from '../src/http/healthApi.js';
import type { WaymarkError } from '../src/errors.js';
import type { AppConfig, PageSummary } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #11: orphan reconciliation, staged remediation, typed back-pressure and /api/health.

const codex: Actor = { agent: 'codex', source: 'declared', session: 'h1', transport: 'mcp-http' };
const claude: Actor = { agent: 'claude-code', source: 'declared', session: 'h2', transport: 'mcp-http' };
const rejection = async (work: () => Promise<unknown>) => await work().then(() => assert.fail('resolved'), (failure: unknown) => failure as WaymarkError);
/** The runtime's state, for the tests that stage a leak the public API cannot produce on purpose. */
const internals = (runtime: BrowserRuntime) => (runtime as unknown as { s: any; reconciler: any }).s;

function chromiumConfig(root: string): AppConfig {
  const config = { ...loadConfig('server', { quiet: true }) };
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 0, restoreWorkspace: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false } };
  config.browser.hygiene = { reconcileIntervalMs: 0, createGraceMs: 0, maxOrphansBeforeRecycle: 2 };
  config.audit = { ...config.audit, directory: join(root, 'audit'), captureScreenshots: false };
  return config;
}

async function fixture(): Promise<{ server: Server; site: string }> {
  const server = createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end("self.addEventListener('fetch', e => { if (new URL(e.request.url).pathname === '/return') e.respondWith(new Response('from worker')); });");
      return;
    }
    res.setHeader('content-type', 'text/html');
    const worker = req.url === '/with-worker' ? "<script>navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => { document.title = 'worker ready'; });</script>" : '';
    res.end(`<title>H ${req.url}</title><p>Hygiene ${req.url}</p>${worker}`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  return { server, site: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

test('the reconciler closes orphan pages and DevTools targets, keeps every owned tab, records each remedy, and a site whose worker it closed opens again', { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-hygiene-'));
  const { server, site } = await fixture();
  const config = chromiumConfig(root);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  try {
    await runtime.launch();
    const a = await runAs(codex, () => runtime.tabs('new', undefined, `${site}/a`)) as PageSummary;
    const b = await runAs(codex, () => runtime.tabs('new', undefined, `${site}/b`)) as PageSummary;
    const s = internals(runtime);
    const context = s.context as BrowserContext;
    // 1. An open aborted half way: the page exists, the runtime's bookkeeping of it does not.
    const aborted = await context.newPage();
    await aborted.goto(`${site}/aborted`);
    s.ops.unregister(s.ids.get(aborted), null);
    s.ids.delete(aborted);
    // 2. A DevTools target nothing owns: the service worker of a site no tab shows any more. The next visit starts it again.
    const workerSite = site.replace('127.0.0.1', 'localhost'), page = await runtime.getPage(a.id);
    const revisit = async () => {
      const reply = await page.goto(workerSite + '/return', { timeout: 10000 });
      assert.ok(reply?.fromServiceWorker());
      assert.equal(await reply.text(), 'from worker');
    };
    await runAs(codex, () => runtime.navigateAction(a.id, 'url', workerSite + '/with-worker'));
    await page.waitForFunction(() => document.title === 'worker ready', undefined, { timeout: 10000 });
    await revisit();
    await runAs(codex, () => runtime.navigateAction(a.id, 'url', `${site}/elsewhere`));
    const live = (await runtime.tabs('list') as PageSummary[]).map(tab => tab.id);

    const report = await runtime.reconcile('on-demand');
    assert.ok(aborted.isClosed(), 'the half-opened page is closed');
    assert.deepEqual((await runtime.tabs('list') as PageSummary[]).map(tab => tab.id), live, 'owned tabs are untouched');
    assert.match(JSON.stringify(await runtime.read(b.id)), /Hygiene \/b/);
    assert.match(JSON.stringify(await runtime.read(a.id)), /Hygiene \/elsewhere/);
    assert.deepEqual(report.orphans.map(orphan => orphan.kind).sort(), ['page', 'service_worker'], JSON.stringify(report.orphans));
    assert.ok(report.orphans.find(orphan => orphan.kind === 'service_worker')?.targetId);
    await revisit();
    const census = (await runtime.health()).processCounts;
    assert.ok(census.Tab <= live.length + 1, `renderers ${census.Tab} for ${live.length} live tabs`);
    const entries = runtime.audit.list(100, event => event.action === 'system/reconcile');
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      assert.equal(entry.actor?.source, 'system');
      assert.equal(entry.status, 'info');
      assert.equal((entry.detail as { stage: string; reason: string }).stage, 'orphan');
      assert.equal((entry.detail as { reason: string }).reason, 'on-demand');
    }
    assert.equal((await runtime.health()).reconciler.orphansClosed, 2);
    // A second run finds nothing more to do.
    assert.deepEqual((await runtime.reconcile('on-demand')).orphans, []);
  } finally { await runtime.close(); server.close(); removeDir(root); }
});

test('stage 2 recycles only the leaking profile context into lazy tabs; stage 3 restarts only the shard over budget', { timeout: 90000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-recycle-'));
  const { server, site } = await fixture();
  const config = chromiumConfig(root);
  config.profiles = { leaky: {}, calm: {} };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  try {
    await runtime.launch();
    const leaky = await runAs(codex, () => runtime.tabs('new', undefined, `${site}/leaky`, { profile: 'leaky' })) as PageSummary;
    const calm = await runAs(claude, () => runtime.tabs('new', undefined, `${site}/calm`, { profile: 'calm' })) as PageSummary;
    const s = internals(runtime);
    const calmPage = await runtime.getPage(calm.id);
    // The leaky profile keeps spawning pages nobody owns.
    const leakyContext = await s.profileContexts.get('leaky') as BrowserContext;
    for (const n of [1, 2]) {
      const stray = await leakyContext.newPage();
      s.ops.unregister(s.ids.get(stray), null);
      s.ids.delete(stray);
      void stray.goto(`${site}/stray-${n}`).catch(() => undefined);
    }
    const report = await runtime.reconcile('on-demand');
    assert.equal(report.recycled, 'leaky');
    assert.equal(s.profileContexts.has('leaky'), false, 'the leaky context is closed');
    assert.equal(s.profileContexts.has('calm'), true);
    assert.equal(calmPage.isClosed(), false, 'the other profile is untouched');
    const recycled = runtime.audit.list(100, event => event.action === 'system/reconcile' && (event.detail as { stage: string }).stage === 'recycle_context');
    assert.equal(recycled.length, 1);
    assert.equal((recycled[0].detail as { profile: string }).profile, 'leaky');
    // Its tab is listed while parked, and comes back under the same id, profile and owner on its next use.
    const listed = await runtime.tabs('list') as PageSummary[];
    assert.ok(listed.some(tab => tab.id === leaky.id && tab.profile === 'leaky'));
    const read = await runAs(codex, () => runtime.read(leaky.id)) as { page: number; text: string };
    assert.equal(read.page, leaky.id);
    assert.match(read.text, /Hygiene \/leaky/);
    assert.equal(await runtime.profileOf(leaky.id), 'leaky');
    assert.equal(runtime.openerOf(leaky.id)?.session, codex.session);

    // Stage 3: only the shard whose renderers are over budget restarts.
    const restarted: Array<[number, string]> = [];
    (runtime as unknown as { reconciler: any }).reconciler.shards = {
      renderersByShard: () => [{ shardId: 1, renderers: 3, responsive: true }, { shardId: 2, renderers: 999, responsive: true }],
      restartShard: async (shardId: number, reason: string) => { restarted.push([shardId, reason]); }
    };
    const third = await runtime.reconcile('periodic');
    assert.equal(third.restartedShard, 2);
    assert.deepEqual(restarted, [[2, 'hygiene_stage3']]);
    assert.ok(runtime.audit.list(20).some(event => event.action === 'system/reconcile' && (event.detail as { stage: string; shardId: number }).stage === 'restart_shard' && (event.detail as { shardId: number }).shardId === 2));
  } finally { await runtime.close(); server.close(); removeDir(root); }
});

class FakePage extends EventEmitter {
  closed = false;
  constructor(private address = 'about:blank') { super(); }
  url() { return this.address; }
  async title() { return this.address; }
  isClosed() { return this.closed; }
  async goto(url: string) { this.address = url; }
  async waitForTimeout() {}
  async close() { if (!this.closed) { this.closed = true; this.emit('close'); } }
}

function fakeRuntime(config: AppConfig, metrics: Array<{ type: string; pid: number; memory?: { workingSetSize: number } }>) {
  const pages: FakePage[] = [new FakePage('https://start.test/')];
  let slow = 0;
  const context = new EventEmitter() as EventEmitter & { pages: () => Page[]; newPage: () => Promise<Page> };
  context.pages = () => pages as unknown as Page[];
  context.newPage = async () => {
    if (slow) await new Promise(done => setTimeout(done, slow));
    const page = new FakePage();
    pages.push(page);
    context.emit('page', page);
    return page as unknown as Page;
  };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config), {
    context: context as unknown as BrowserContext, close: async () => undefined, appMetrics: () => metrics
  });
  return { runtime, slowOpens: (ms: number) => { slow = ms; } };
}

test('overload is refused at once with ENGINE_BUSY and retryAfter; /api/health reports app metrics, lag, DevTools and open latency', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-health-'));
  const config = { ...loadConfig('desktop', { form: './config/electron.json', quiet: true }) };
  config.browser = { ...config.browser, engine: 'electron', settleMs: 0, ambientMouse: { ...config.browser.ambientMouse, enabled: false }, hygiene: { maxInFlightOpens: 1, busyRetryAfterMs: 1234, reconcileIntervalMs: 0 } };
  config.audit = { ...config.audit, directory: root, captureScreenshots: false };
  const metrics = [{ type: 'Browser', pid: 10 }, { type: 'Tab', pid: 11, memory: { workingSetSize: 51200 } }, { type: 'Tab', pid: 12 }, { type: 'GPU', pid: 13 }, { type: 'Utility', pid: 14 }];
  const { runtime, slowOpens } = fakeRuntime(config, metrics);
  const app = express();
  attachHealthApi(app, runtime);
  const http = await new Promise<Server>(done => { const server = app.listen(0, '127.0.0.1', () => done(server)); });
  try {
    await runtime.launch();
    await runAs(codex, () => runtime.tabs('new', undefined, 'https://quick.test/'));
    slowOpens(400);
    const first = runAs(codex, () => runtime.tabs('new', undefined, 'https://slow.test/'));
    const started = performance.now();
    const busy = await rejection(() => runAs(claude, () => runtime.tabs('new', undefined, 'https://more.test/')));
    const took = performance.now() - started;
    assert.equal(busy.code, 'ENGINE_BUSY');
    assert.equal(busy.data.retryAfter, 1234);
    assert.equal(busy.data.reason, 'in_flight_opens');
    assert.ok(took < 50, `refused in ${took.toFixed(1)} ms`);
    assert.ok(Array.isArray(await runtime.tabs('list')), 'tabs.list is never refused');
    const res = await fetch(`http://127.0.0.1:${(http.address() as { port: number }).port}/api/health`);
    assert.equal(res.status, 200, '/api/health answers while busy');
    const health = await res.json();
    assert.deepEqual(health.processCounts, { Browser: 1, Tab: 2, GPU: 1, Utility: 1 });
    assert.equal(health.totalProcesses, 5);
    assert.deepEqual(health.processes.map((item: { pid: number }) => item.pid), [10, 11, 12, 13, 14]);
    assert.equal(health.source, 'app-metrics');
    assert.equal(health.inFlightOpens, 1);
    for (const key of ['p50', 'p90', 'max']) assert.equal(typeof health.eventLoopLagMs[key], 'number');
    assert.equal(typeof health.cdpRttP90Ms, 'number');
    assert.ok(health.openP90Ms >= 0);
    assert.ok(Object.keys(health.perSessionOpenP90Ms).some(key => key.includes('h1')), JSON.stringify(health.perSessionOpenP90Ms));
    assert.equal(health.ok, true);
    await first;
    const after = await (await fetch(`http://127.0.0.1:${(http.address() as { port: number }).port}/api/health`)).json();
    assert.ok(after.openP90Ms >= 300, `the slow open shows in openP90Ms (${after.openP90Ms})`);
    // Opens are accepted again once nothing is in flight.
    assert.equal(((await runAs(claude, () => runtime.tabs('new', undefined, 'https://later.test/'))) as PageSummary).url, 'https://later.test/');
    // An explicit overload flag refuses opens and actions, and clears.
    runtime.selfHealth.setOverloaded('shard_restarting');
    assert.equal((await rejection(() => runtime.tabs('new', undefined, 'https://x.test/'))).data.reason, 'shard_restarting');
    runtime.selfHealth.setOverloaded(undefined);
  } finally { http.close(); await runtime.close(); removeDir(root); }
});
