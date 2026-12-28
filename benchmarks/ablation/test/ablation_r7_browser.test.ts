import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { Page } from 'playwright-core';
import { BrowserRuntime } from '../../../src/browser/BrowserRuntime.js';
import type { RunConfig } from '../config.js';
import { createRuntime, DEFAULT_RUN_CONFIG } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { guardAttempt } from '../navGuard.js';
import { writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';

/**
 * Review r7 §2.2 (单独检查清场) and §2.4 (网络) in a real headless browser. Cleanup: a task tab that cannot be closed
 * must stop the session before the next cell. Network: a second local receiver must get zero requests from the attempt
 * page over WebSocket, from another page the attempt opened, and from a worker the page started (HTTP, a redirect hop,
 * WebSocket). Each was red on d437292 (the WebSocket upgrade reached the receiver, the second cell ran).
 */

let home: Server, foreign: Server, homeOrigin = '', foreignOrigin = '', runtime: BrowserRuntime, runtimeDir = '';
const foreignHits: string[] = [];

const html = (body: string) => `<!doctype html><title>t</title>${body}`;

before(async () => {
  foreign = createServer((req, res) => { foreignHits.push(`http ${req.url}`); res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }); res.end('x'); });
  foreign.on('upgrade', (req, socket) => { foreignHits.push(`upgrade ${req.url}`); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  home = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const page = (body: string) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html(body)); };
    const ws = foreignOrigin.replace('http:', 'ws:');
    if (path === '/ws') return page(`<script>try { new WebSocket('${ws}/page-ws'); } catch (e) {}</script>`);
    if (path === '/popup-ws') return page(`<button id="b" onclick="const w = window.open(''); try { new w.WebSocket('${ws}/popup-ws'); } catch (e) {}">go</button>`);
    if (path === '/worker') return page(`<script>const src = "fetch('${foreignOrigin}/worker-fetch').catch(() => {}); fetch('${homeOrigin}/to-foreign').catch(() => {}); try { new WebSocket('${ws}/worker-ws'); } catch (e) {}"; new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));</script>`);
    if (path === '/to-foreign') { res.writeHead(302, { location: `${foreignOrigin}/worker-redirect` }); res.end(); return; }
    if (path === '/url-worker') return page(`<script>new Worker('/worker.js');</script>`);
    if (path === '/worker.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(`fetch('${foreignOrigin}/url-worker-fetch').catch(() => {}); try { new WebSocket('${ws}/url-worker-ws'); } catch (e) {}`); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
  });
  for (const server of [foreign, home]) await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  foreignOrigin = `http://127.0.0.1:${(foreign.address() as { port: number }).port}`;
  homeOrigin = `http://127.0.0.1:${(home.address() as { port: number }).port}`;
  const created = await createRuntime(DEFAULT_RUN_CONFIG.wait_policy);
  runtime = created.runtime; runtimeDir = created.dir;
});

after(async () => {
  await runtime?.close().catch(() => undefined);
  for (const server of [home, foreign]) { server?.closeAllConnections(); server?.close(); }
  try { rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* browser may hold a file */ }
});

async function guarded(name: string, run: (page: Page) => Promise<void>) {
  const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
  const page = await runtime.getPage(tab.id);
  const guard = await guardAttempt(page, [homeOrigin], { attempt_id: `att-${name}`, op: () => `att-${name}:1` });
  try { await run(page); } finally {
    for (const other of page.context().pages()) if (other !== page) await other.close().catch(() => undefined);
    await guard.release();
    await runtime.tabs('close', tab.id).catch(() => undefined);
  }
  return guard;
}

/** Waits until the receiver has been quiet for a while (bounded), so a late request is still counted. */
const settle = async (page: Page) => { await page.waitForTimeout(600); };

test('review r7 §2.4 network: a WebSocket of the attempt page to another receiver never reaches it', async () => {
  foreignHits.length = 0;
  const guard = await guarded('ws', async page => { await page.goto(`${homeOrigin}/ws`); await settle(page); });
  assert.deepEqual(foreignHits, [], 'd437292: the WebSocket upgrade reached the second receiver');
  assert.ok(guard.blocked().some(b => b === `csp ${foreignOrigin}`), `the refusal is counted: ${JSON.stringify(guard.blocked())}`);
});

test('review r7 §2.4 network: a WebSocket created in another page the attempt opened never reaches the receiver', async () => {
  foreignHits.length = 0;
  await guarded('popup-ws', async page => {
    await page.goto(`${homeOrigin}/popup-ws`);
    await Promise.all([page.context().waitForEvent('page'), page.click('#b')]);
    await settle(page);
  });
  assert.deepEqual(foreignHits, [], 'a WebSocket of the opened page reached the second receiver');
});

test('review r7 §2.4 network: a worker the page started reaches no other receiver (fetch, redirect hop, WebSocket)', async () => {
  foreignHits.length = 0;
  await guarded('worker', async page => { await page.goto(`${homeOrigin}/worker`); await settle(page); });
  await guarded('url-worker', async page => { await page.goto(`${homeOrigin}/url-worker`); await settle(page); });
  assert.deepEqual(foreignHits, [], 'a worker request reached the second receiver');
});

test('review r7 §2.2 cleanup: a task tab that cannot be closed stops the session before the next cell', async () => {
  const runDir = join(mkdtempSync(join(tmpdir(), 'wm-abl-r7-cleanup-')), 'run');
  writePlan(runDir, { study: 'r7-cleanup', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }, { id: 'contact-edit' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: 'cleanup' });
  const config = { executor: 'browser', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(import.meta.dirname, '..', 'prices', 'scripted-test.json') } as unknown as RunConfig;
  const tabs = BrowserRuntime.prototype.tabs, getPage = BrowserRuntime.prototype.getPage;
  const stuck = new Set<number>();
  // Closing a task tab fails, through the runtime and through the page itself (the reviewer's injection).
  BrowserRuntime.prototype.tabs = async function (this: BrowserRuntime, ...args: Parameters<BrowserRuntime['tabs']>) {
    if (args[0] === 'close' && stuck.has(Number(args[1]))) throw new Error('injected: tab close failed');
    const out = await tabs.apply(this, args) as { id?: number };
    if (args[0] === 'new' && args[2] === 'about:blank' && typeof out?.id === 'number') stuck.add(out.id);
    return out;
  } as BrowserRuntime['tabs'];
  BrowserRuntime.prototype.getPage = async function (this: BrowserRuntime, id: number) {
    const page = await getPage.call(this, id);
    if (stuck.has(id)) Object.defineProperty(page, 'close', { configurable: true, value: async () => { throw new Error('injected: page close failed'); } });
    return page;
  };
  let error = '';
  try { await runWorker(runDir, config, { worker: 0, workers: 1 }); } catch (err) { error = (err as Error).message; } finally { BrowserRuntime.prototype.tabs = tabs; BrowserRuntime.prototype.getPage = getPage; }
  const started = readRows<{ type: string }>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows.filter(r => r.type === 'attempt_started').length;
  assert.equal(started, 1, `d437292: the second cell ran with the first task tab still open (${error})`);
  assert.match(error, /quarantined/);
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false);
  assert.match(summary.gate.reasons.join(), /cleanup could not be confirmed|not sealed/);
});
