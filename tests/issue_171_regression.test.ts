import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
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

// Issue #171: a browser lists surfaces of its own next to the tabs, more of them on Windows than in headless Linux.
// They were counted as leaked renderers, so a fresh profile with one tab was closed for `excess_renderers`.

const agent: Actor = { agent: 'codex', source: 'declared', session: 'i171', transport: 'mcp-http' };
type Target = { targetId: string; type: string; url: string };
const target = (type: string, url: string, n: number): Target => ({ targetId: `injected-${n}`, type, url });

/** The seven besides the tab. Injected: a headless Linux browser has none of them. */
const BROWSER_SURFACES = [
  ['page', 'chrome://omnibox-popup.top-chrome/'], ['page', 'chrome://newtab/'], ['page', 'chrome-untrusted://new-tab-page/'], ['page', 'edge://sidebar/'],
  ['background_page', 'chrome-extension://nkeimhogjdpnpccoofpliimaahmaaome/background.html'], ['service_worker', 'chrome-extension://fignfifoniblkonapihmkfakmlgkbkcf/sw.js'], ['webview', 'chrome://side-panel/']
].map(([type, url], n) => target(type, url, n));

/** Server mode, the default hygiene settings, one named profile with one tab; `extra` is added to what the browser lists. */
async function oneTab(t: TestContext, html = '<title>One tab</title><p>fresh</p>') {
  const root = mkdtempSync(join(tmpdir(), 'wm-171-'));
  const server: Server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/worker.js' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/worker.js' ? "self.addEventListener('fetch', () => undefined)" : req.url === '/framed' ? "<title>framed</title><script>navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => parent.postMessage('ready', '*'))</script>" : html);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config = { ...loadConfig('server', { quiet: true }), profiles: { signed: {} } };
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 0, restoreWorkspace: false, openHomeOnStartup: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false }, hygiene: { reconcileIntervalMs: 0, createGraceMs: 0 } };
  config.network = { ...config.network, checkEgress: false };
  config.audit = { ...config.audit, directory: join(root, 'audit'), captureScreenshots: false };
  config.taskDirectory = join(root, 'tasks');
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  t.after(async () => { await runtime.close(); server.closeAllConnections(); server.close(); removeDir(root); });
  const tab = await runAs(agent, () => runtime.tabs('new', undefined, `${site}/`, { profile: 'signed' })) as PageSummary;
  const context = await (runtime as unknown as { s: { profileContexts: Map<string, Promise<BrowserContext>> } }).s.profileContexts.get('signed')!;
  const listed: Target[] = [];
  const list = (extra: Target[]) => {
    const open = context.newCDPSession.bind(context);
    context.newCDPSession = async page => {
      const session = await open(page);
      const send = session.send.bind(session) as (method: string, params?: unknown) => Promise<any>;
      session.send = (async (method: string, params?: { targetId?: string }) => {
        if (method === 'Target.closeTarget' && params?.targetId?.startsWith('injected-')) return { success: false };
        const answer = await send(method, params);
        if (method !== 'Target.getTargets') return answer;
        listed.push(...answer.targetInfos);
        return { ...answer, targetInfos: [...answer.targetInfos, ...extra] };
      }) as typeof session.send;
      return session;
    };
  };
  const recycles = () => runtime.audit.list(100, event => (event.detail as { stage?: string } | undefined)?.stage === 'recycle_context').map(event => event.detail as Record<string, unknown>);
  return { runtime, context, tab, site, list, listed, recycles };
}

test('#171: a fresh profile with one tab is not recycled for the surfaces the browser itself opened', { timeout: 60000 }, async t => {
  const f = await oneTab(t);
  f.list(BROWSER_SURFACES);
  const report = await f.runtime.reconcile('on-demand');
  assert.equal(report.recycled, undefined, JSON.stringify(f.recycles()));
  assert.deepEqual(report.orphans, []);
  assert.equal((await f.runtime.getPage(f.tab.id)).isClosed(), false);
  assert.deepEqual([report.census.byProfile.signed, report.census.unowned], [1, {}], 'one renderer is the tab, the rest is the browser');
  // Windows builds open these seven for real next to the injected ones (seen on Windows 11: 14 in total).
  assert.ok(report.census.browserSurfaces >= BROWSER_SURFACES.length, String(report.census.browserSurfaces));
  assert.ok((await f.runtime.health()).processCounts.Tab <= 2, 'health and the shard budget count tabs, not surfaces');
});

test('service workers without open tabs still count towards health but cannot trigger a profile recycle', async t => {
  const f = await oneTab(t);
  const workers = Array.from({ length: 7 }, (_, n) => target('service_worker', `https://idle-${n}.test/sw.js`, n));
  f.list(workers);
  const report = await f.runtime.reconcile('on-demand');
  assert.equal(report.census.serviceWorkers, workers.length);
  assert.deepEqual(report.census.unowned, {});
  assert.equal(report.recycled, undefined);
});

test('#171: renderers of web content that nothing uses and that do not close still get the profile recycled', { timeout: 60000 }, async t => {
  const f = await oneTab(t);
  const orphans = Array.from({ length: 7 }, (_, n) => target(n < 5 ? 'page' : 'shared_worker', n === 0 ? '' : `https://gone-${n}.test/`, n));
  f.list(orphans.slice(1));
  assert.equal((await f.runtime.reconcile('on-demand')).recycled, undefined, 'six is within rendererSlack');
  f.list([orphans[0]]);
  assert.equal((await f.runtime.reconcile('on-demand')).recycled, 'signed');
  const [detail] = f.recycles();
  assert.equal(detail.why, 'excess_renderers');
  assert.equal(detail.unowned, 7);
  assert.deepEqual(detail.unownedKinds, { 'page https:': 4, 'shared_worker https:': 2, 'page no address': 1 }, 'the ledger says what they were');
  assert.ok((await f.runtime.tabs('list') as PageSummary[]).some(tab => tab.id === f.tab.id), 'its tab is parked, not lost');
});

test('#171: the worker of a frame on another origin belongs to the tab that shows the frame', { timeout: 60000 }, async t => {
  const f = await oneTab(t, "<title>host</title><script>addEventListener('message', () => { document.title = 'framed'; }); const f = document.createElement('iframe'); f.src = location.href.replace('127.0.0.1', 'localhost') + 'framed'; document.documentElement.append(f)</script>");
  f.list([]);
  await (await f.runtime.getPage(f.tab.id)).waitForFunction(() => document.title === 'framed', undefined, { timeout: 15000 });
  const report = await f.runtime.reconcile('on-demand');
  assert.ok(f.listed.some(item => item.type === 'service_worker' && item.url.startsWith('http://localhost')), JSON.stringify(f.listed));
  assert.deepEqual(report.orphans, []);
});
