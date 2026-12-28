import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { runAs } from '../../../src/audit/Actor.js';
import type { BrowserRuntime } from '../../../src/browser/BrowserRuntime.js';
import { armById } from '../arms.js';
import { agentActor, WaymarkBackend } from '../backend.js';
import { createRuntime, DEFAULT_RUN_CONFIG } from '../config.js';
import { DomObserver } from '../observe.js';
import { guardAttempt } from '../navGuard.js';
import { executeTool } from '../toolExec.js';
import { call, execContext, refNamed } from './ablation_support.js';

/**
 * Review r5 §2.1, §3 and §6 in a real headless browser: R and L0 must reach the same operable elements (a button
 * inside an iframe), explicit deltas and conditional reads must really hit on the same page, a single step and a
 * one-element batch must behave the same in the real runtime, and the DOM observer must cover open shadow roots and
 * report frames that went away.
 */

const PAGES: Record<string, string> = {
  '/frame-host': '<!doctype html><title>Host</title><h1>Host</h1><iframe src="/frame-inner" title="inner"></iframe>',
  '/frame-inner': '<!doctype html><title>Inner</title><button id="b">Pay now</button>',
  '/form': '<!doctype html><title>Form</title><h1>Form</h1><label>Phone <input name="phone" value="1"></label><p>Static text</p>',
  '/shadow': '<!doctype html><title>Shadow</title><div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<p>inside</p>";</script>'
};

let server: Server, origin = '', runtime: BrowserRuntime, runtimeDir = '';

before(async () => {
  server = createServer((req, res) => { const body = PAGES[new URL(req.url ?? '/', 'http://x').pathname]; res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }); res.end(body ?? 'no'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const created = await createRuntime(DEFAULT_RUN_CONFIG.wait_policy);
  runtime = created.runtime; runtimeDir = created.dir;
});

after(async () => {
  await runtime?.close().catch(() => undefined);
  server?.closeAllConnections(); server?.close();
  try { rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* browser may hold a file */ }
});

async function openTab(_path: string, opts: { guard?: boolean } = {}) {
  const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
  const page = await runtime.getPage(tab.id);
  const guard = opts.guard ? await guardAttempt(page, [origin]) : null;
  return { tab: tab.id, page, guard: guard!, close: async () => { await guard?.release(); await runtime.tabs('close', tab.id).catch(() => undefined); } };
}

test('review §2.1: R reaches the same operable refs as L0 when the only button is inside an iframe', async () => {
  const { tab, page, guard, close } = await openTab('/frame-host', { guard: true });
  try {
    await runAs(agentActor('frames'), () => runtime.navigateAction(tab, 'url', `${origin}/frame-host`));
    const backend = new WaymarkBackend(runtime, tab, page, agentActor('frames'), guard);
    const compact = await backend.snapshot({}) as { refs?: Record<string, { name: string }> };
    const payRef = Object.values(compact.refs ?? {}).find(info => info.name === 'Pay now');
    assert.ok(payRef, 'L0 lists the iframe button');
    const r = await backend.fullAx() as { tree?: string; value?: { tree: string } };
    const tree = r.tree ?? r.value?.tree ?? '';
    assert.match(tree, /Pay now/, 'R shows the iframe button');
    const missing = Object.keys(compact.refs ?? {}).filter(ref => !tree.includes(`[ref=${ref}]`));
    assert.deepEqual(missing, [], 'every ref L0 can act on is shown to R');
  } finally { await close(); }
});

test('review §6: changes inside an open shadow root are counted', async () => {
  const { tab, page, close } = await openTab('/shadow');
  try {
    const observer = await DomObserver.attach(page);
    await runAs(agentActor('shadow'), () => runtime.navigateAction(tab, 'url', `${origin}/shadow`));
    await observer.markStart();
    await page.evaluate(() => { const root = document.getElementById('host')!.shadowRoot!; const b = document.createElement('button'); b.textContent = 'New'; root.appendChild(b); b.setAttribute('data-agent-ref', 'e77'); });
    const dom = await observer.cutoff();
    assert.ok(dom.nodes_added >= 1, `nodes_added ${dom.nodes_added}`);
    assert.ok(dom.attributes_ref >= 1, `attributes_ref ${dom.attributes_ref}`);
  } finally { await close(); }
});

test('review §6: a frame removed before cutoff is reported, not silently dropped', async () => {
  const { tab, page, close } = await openTab('/frame-host');
  try {
    const observer = await DomObserver.attach(page);
    await runAs(agentActor('gone'), () => runtime.navigateAction(tab, 'url', `${origin}/frame-host`));
    await observer.markStart();
    await page.evaluate(() => document.querySelector('iframe')!.remove());
    const dom = await observer.cutoff() as unknown as Record<string, unknown>;
    const listed = JSON.stringify([dom.frames_uncovered, dom.frames_partial ?? []]);
    assert.match(listed, /frame-inner/, 'the removed frame is listed as not fully covered');
  } finally { await close(); }
});


test('review §2.1: an explicit delta and a conditional read really hit on the same page, and the observation says so', async () => {
  const { tab, page, guard, close } = await openTab('/form', { guard: true });
  try {
    await runAs(agentActor('hits'), () => runtime.navigateAction(tab, 'url', `${origin}/form`));
    const backend = new WaymarkBackend(runtime, tab, page, agentActor('hits'), guard);
    const c = execContext(armById('L1'), backend, { origins: [origin] });
    const first = await executeTool(c, call('snapshot', {}));
    const ref = refNamed(first.content, 'Phone');
    assert.ok(ref, first.content);
    // Review r6 §1: each observation also says whether a delta / conditional read could have hit and what it would be.
    const seen = (o: typeof first.observation) => o && [o.kind, o.requested, o.mode, o.eligible, o.would_mode, o.fallback_reason];
    assert.deepEqual(seen(first.observation), ['snapshot', { since: false }, 'full', false, 'full', null]);
    assert.equal((await executeTool(c, call('act', { kind: 'fill', ref, value: '2' }))).ok, true);
    assert.deepEqual(seen((await executeTool(c, call('snapshot', { since: 'last' }))).observation), ['snapshot', { since: true }, 'delta', true, 'delta', null]);
    assert.deepEqual(seen((await executeTool(c, call('snapshot', { since: 'last' }))).observation), ['snapshot', { since: true }, 'unchanged', true, 'unchanged', null]);
    assert.deepEqual(seen((await executeTool(c, call('read', {}))).observation), ['read', { ifNoneMatch: false }, 'full', false, 'full', null]);
    assert.deepEqual(seen((await executeTool(c, call('read', { ifNoneMatch: 'last' }))).observation), ['read', { ifNoneMatch: true }, 'unchanged', true, 'unchanged', null]);
  } finally { await close(); }
});

test('review §2.2: in the real runtime a single fill and a one-element batch fill have the same effect and result', async () => {
  const { tab, page, guard, close } = await openTab('/form', { guard: true });
  try {
    await runAs(agentActor('eq'), () => runtime.navigateAction(tab, 'url', `${origin}/form`));
    const backend = new WaymarkBackend(runtime, tab, page, agentActor('eq'), guard);
    const c = execContext(armById('L2'), backend, { origins: [origin] });
    const snap = await executeTool(c, call('snapshot', {}));
    const ref = refNamed(snap.content, 'Phone');
    const single = await executeTool(c, call('act', { kind: 'fill', ref, value: 'single' }));
    const valueAfterSingle = await page.inputValue('input[name=phone]');
    const batch = await executeTool(c, call('batch', { steps: [{ kind: 'fill', ref, value: 'batched' }] }));
    const valueAfterBatch = await page.inputValue('input[name=phone]');
    assert.deepEqual([single.ok, single.errorCode, single.dispatched, valueAfterSingle], [true, null, 1, 'single']);
    assert.deepEqual([batch.ok, batch.errorCode, batch.dispatched, valueAfterBatch], [true, null, 1, 'batched']);
    const missing = await executeTool(c, call('act', { kind: 'click', role: 'button', name: 'No such button', expect: { text: 'never' } }));
    const missingBatch = await executeTool(c, call('batch', { steps: [{ kind: 'click', role: 'button', name: 'No such button', expect: { text: 'never' } }] }));
    assert.deepEqual([missing.ok, missing.errorCode], [missingBatch.ok, missingBatch.errorCode], 'the same failure code from act and from a one-step batch');
  } finally { await close(); }
});

test('review §2.2: a link to another origin is aborted by the navigation guard and counted', async () => {
  const other = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>Elsewhere</title>elsewhere'); });
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', () => resolve()));
  const otherOrigin = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
  const { tab, page, close } = await openTab('/form');
  try {
    await runAs(agentActor('guard'), () => runtime.navigateAction(tab, 'url', `${origin}/form`));
    const guard = await guardAttempt(page, [origin]);
    try {
      await page.evaluate(url => { location.href = url; }, `${otherOrigin}/x`).catch(() => undefined);
      await page.waitForTimeout(500);
      assert.ok(!page.url().startsWith(otherOrigin), `the tab reached ${page.url()}`);
      assert.deepEqual([...new Set(guard.blocked())], [otherOrigin]);
    } finally { await guard.release(); }
  } finally { await close(); other.closeAllConnections(); other.close(); }
});
