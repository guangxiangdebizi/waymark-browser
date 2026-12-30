import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { runAs } from '../../../src/audit/Actor.js';
import type { BrowserRuntime } from '../../../src/browser/BrowserRuntime.js';
import { ATTEMPT_HEADER } from '../adapters/types.js';
import { armById } from '../arms.js';
import { agentActor, WaymarkBackend, type BackendHooks } from '../backend.js';
import { createRuntime, DEFAULT_RUN_CONFIG } from '../config.js';
import { guardAttempt } from '../navGuard.js';
import { closeOtherPages } from '../runners.js';
import { executeTool } from '../toolExec.js';
import { call, execContext, refNamed } from './ablation_support.js';

/**
 * Review r6 §2.5 and §2.6 in a real headless browser. The navigation guard is checked by a second receiver that must
 * get zero requests (redirect hops, subresources, frames, popups, window.open, target=_blank, meta refresh, fetch, form
 * posts); arm R's two captures by a ref moved to another node between them; the abort taxonomy by a click that
 * downloads, one that opens a page and one that loads a new document before a ref step.
 */

let home: Server, foreign: Server, homeOrigin = '', foreignOrigin = '', runtime: BrowserRuntime, runtimeDir = '';
const foreignHits: string[] = [], homeHits: string[] = [];
const homeHeaders = new Map<string, IncomingHttpHeaders>();

const html = (body: string, title = 'Page') => `<!doctype html><title>${title}</title>${body}`;

function homePage(path: string): { status: number; headers: Record<string, string>; body: string } {
  const page = (body: string) => ({ status: 200, headers: { 'content-type': 'text/html' }, body: html(body) });
  const to = (location: string) => ({ status: 302, headers: { location }, body: '' });
  switch (path) {
    case '/start': return page('<h1>Start</h1><button onclick="fetch(\'/wrong-clicked\')">Wrong one</button><button onclick="fetch(\'/wrong2-clicked\')">Wrong two</button>');
    case '/chain': return to('/hop2');
    case '/hop2': return to(`${foreignOrigin}/landed`);
    case '/to-foreign': return to(`${foreignOrigin}/via`);
    case '/to-foreign-pop': return to(`${foreignOrigin}/pop`);
    case '/to-foreign-blank': return to(`${foreignOrigin}/blank`);
    case '/subres': return page(`<img src="${foreignOrigin}/img.png"><script src="${foreignOrigin}/s.js"></script><link rel="stylesheet" href="${foreignOrigin}/c.css"><iframe src="${foreignOrigin}/frame"></iframe><iframe src="/to-foreign"></iframe><script>fetch('${foreignOrigin}/fetch').catch(() => {}); fetch('/to-foreign').catch(() => {});</script>`);
    case '/popup': return page('<button id="open" onclick="window.open(\'/to-foreign-pop\')">Open</button><a id="blank" target="_blank" href="/to-foreign-blank">Blank</a>');
    case '/meta': return page(`<meta http-equiv="refresh" content="0;url=${foreignOrigin}/meta">`);
    case '/post': return page(`<form id="f" method="post" action="${foreignOrigin}/post"><input name="a" value="1"></form><script>document.getElementById('f').submit();</script>`);
    case '/tagged': return to('/tagged-final');
    case '/tagged-final': return page('<p>tagged</p>');
    case '/download': return page('<a href="/file.bin">Get file</a><button onclick="fetch(\'/next-clicked\')">Next</button>');
    case '/file.bin': return { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="file.bin"' }, body: 'bytes' };
    case '/opener': return page('<button onclick="window.open(\'/start\')">Open</button><button onclick="fetch(\'/next-clicked\')">Next</button>');
    case '/nav': return page('<a href="/start">Go</a><button onclick="fetch(\'/after-clicked\')">After</button>');
    case '/swap': return page('<button id="b">Pay</button><button>Other</button>');
    default: return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'ok' };
  }
}

before(async () => {
  foreign = createServer((req, res) => { foreignHits.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>Elsewhere</title><a href="/x">x</a>'); });
  home = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    homeHits.push(path); homeHeaders.set(path, req.headers);
    const out = homePage(path);
    res.writeHead(out.status, out.headers); res.end(out.body);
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

async function attemptTab(name: string, hooks?: BackendHooks) {
  const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
  const page = await runtime.getPage(tab.id);
  const guard = await guardAttempt(page, [homeOrigin], { attempt_id: `att-${name}`, op: () => `att-${name}:1` });
  const backend = new WaymarkBackend(runtime, tab.id, page, agentActor(name), guard, hooks);
  const go = (path: string) => runAs(agentActor(name), () => runtime.navigateAction(tab.id, 'url', `${homeOrigin}${path}`));
  const close = async () => {
    await guard.release();
    await runtime.tabs('close', tab.id).catch(() => undefined);
  };
  return { tab: tab.id, page, guard, backend, go, close };
}

test('review r6 §2.5: no request of the attempt reaches another origin: redirect hops, subresources, frames, popups, meta refresh, fetch, form posts', async () => {
  const t = await attemptTab('guard');
  foreignHits.length = 0; homeHits.length = 0;
  try {
    for (const path of ['/chain', '/subres', '/meta', '/post']) {
      await t.page.goto(`${homeOrigin}${path}`).catch(() => undefined);
      await t.page.waitForTimeout(400);
    }
    await t.page.goto(`${homeOrigin}/popup`).catch(() => undefined);
    // Review r7 (flake): wait for each popup's 'page' event (the guard's listener is registered first, so it has counted
    // by the time this resolves) and for the guard's other-page refusal, instead of a fixed 800 ms sleep.
    for (const button of ['#open', '#blank']) await Promise.all([t.page.context().waitForEvent('page', { timeout: 15_000 }), t.page.click(button)]);
    for (const end = Date.now() + 15_000; !t.guard.blocked().some(entry => entry.startsWith('other-page')) && Date.now() < end;) await new Promise(r => setTimeout(r, 25));
    assert.deepEqual(foreignHits, [], 'the second receiver got requests');
    assert.deepEqual(homeHits.filter(p => p === '/to-foreign-pop' || p === '/to-foreign-blank'), [], 'a popup\'s request left the browser');
    assert.ok(t.guard.pagesOpened() >= 2, `pages opened ${t.guard.pagesOpened()}`);
    const blocked = t.guard.blocked();
    assert.ok(blocked.includes(foreignOrigin), JSON.stringify(blocked));
    assert.ok(blocked.some(entry => entry.startsWith('other-page')), JSON.stringify(blocked));
    // Every hop of an allowed redirect carries the attempt tag.
    await t.page.goto(`${homeOrigin}/tagged`);
    assert.equal(homeHeaders.get('/tagged')?.[ATTEMPT_HEADER], 'att-guard');
    assert.equal(homeHeaders.get('/tagged-final')?.[ATTEMPT_HEADER], 'att-guard');
  } finally {
    await closeOtherPages(t.page);
    await t.close();
  }
});

async function fullAxWith(name: string, moveOnTakes: number[]) {
  const swap = async (take: number) => {
    if (!moveOnTakes.includes(take)) return;
    // A re-render: the button is replaced by a copy. Its ref stays with the node that is gone (runtime #103).
    await t.page.evaluate(() => { const old = document.getElementById('b')!; old.replaceWith(old.cloneNode(true)); });
  };
  const t = await attemptTab(name, { betweenCaptures: swap });
  try {
    await t.go('/swap');
    return await t.backend.fullAx();
  } finally { await t.close(); }
}

test('review r6 §2.5: R: a ref whose node was replaced between the two captures is taken again once, then marked not comparable', async () => {
  const once = await fullAxWith('r-once', [1]);
  assert.deepEqual([once.reachability.same_entity, once.reachability.retaken, once.reachability.comparable], [true, true, true], JSON.stringify(once.reachability));
  const always = await fullAxWith('r-always', [1, 2]);
  assert.deepEqual([always.reachability.retaken, always.reachability.comparable], [true, false], JSON.stringify(always.reachability));
  // While refs were attributes the copy carried the old ref (changed_refs); now the ref names nothing and is missing.
  assert.deepEqual([always.reachability.missing_refs.length, always.reachability.semantic_changed_refs.length, always.reachability.changed_refs.length], [1, 1, 0]);
  const never = await fullAxWith('r-never', []);
  assert.deepEqual([never.reachability.same_entity, never.reachability.retaken, never.reachability.comparable], [true, false, true]);
});

async function batchAfterSnapshot(name: string, path: string, names: [string, string]) {
  const t = await attemptTab(name);
  try {
    await t.go(path);
    const c = execContext(armById('L2'), t.backend, { origins: [homeOrigin] });
    const snap = await executeTool(c, call('snapshot', {}));
    const refs = names.map(n => refNamed(snap.content, n));
    assert.ok(refs.every(Boolean), snap.content);
    homeHits.length = 0;
    const out = await executeTool(c, call('batch', { steps: refs.map(ref => ({ kind: 'click', ref })) }));
    await t.page.waitForTimeout(300);
    return out;
  } finally {
    await closeOtherPages(t.page);
    await t.close();
  }
}

test('review r6 §2.6: a click that downloads ends the batch; the next step is not dispatched', async () => {
  const out = await batchAfterSnapshot('dl', '/download', ['Get file', 'Next']);
  assert.deepEqual([out.errorCode, out.dispatched], ['ABORT_DOWNLOAD', 1], JSON.stringify(out.outcomes));
  assert.ok(!homeHits.includes('/next-clicked'), 'the step after the download reached the page');
});

test('review r6 §2.6: a click that opens a page ends the batch; the next step is not dispatched', async () => {
  const out = await batchAfterSnapshot('pages', '/opener', ['Open', 'Next']);
  assert.deepEqual([out.errorCode, out.dispatched], ['ABORT_NEW_PAGE', 1], JSON.stringify(out.outcomes));
  assert.ok(!homeHits.includes('/next-clicked'));
});

test('review r6 §2.6: after a click loads a new document, a ref of the old one is not dispatched (it may name another element now)', async () => {
  const out = await batchAfterSnapshot('stale', '/nav', ['Go', 'After']);
  assert.deepEqual([out.errorCode, out.dispatched], ['ABORT_STALE_TARGET', 1], JSON.stringify(out.outcomes));
  assert.deepEqual(homeHits.filter(p => p.endsWith('-clicked')), [], 'no button of the new document was clicked');
});
