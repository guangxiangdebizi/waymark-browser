import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Page } from 'playwright-core';
import { after, before, test } from 'node:test';
import { runAs } from '../../../src/audit/Actor.js';
import type { BrowserRuntime } from '../../../src/browser/BrowserRuntime.js';
import { agentActor, WaymarkBackend } from '../backend.js';
import { createRuntime, DEFAULT_RUN_CONFIG } from '../config.js';
import { guardAttempt } from '../navGuard.js';

/**
 * Review r8 §1 (table "同节点换对象；两次捕获之间改名 — 通用层仍成立"): arm R's node identity check (r6 §2.5) does not prove
 * that a ref still means the same thing. Between the compact snapshot that allocated the refs and the full tree the model
 * is shown, the same DOM node is relabelled in place, its role or its link target changes, or its text is edited in
 * place (a characterData change the DOM observer does not count). Each was reported same_entity=true, retaken=false,
 * comparable=true on 89b20f1. Now every ref's role, accessible name, target and state are compared between the two
 * captures together with the document version; a conflict re-takes once, a drift that persists marks the observation
 * not comparable and names the refs (semantic_changed_refs). Real headless browser, local server only.
 */

let site: Server, origin = '', runtime: BrowserRuntime, runtimeDir = '';

const PAGES: Record<string, string> = {
  '/relabel': '<h1>Pay</h1><button id="b">Pay</button><button>Other</button>',
  '/link': '<a id="l" href="/one">Continue</a><button>Other</button>',
  '/text': '<button id="b">Pay</button><p id="t">clock 0</p>'
};

before(async () => {
  site = createServer((req, res) => {
    const body = PAGES[new URL(req.url ?? '/', 'http://x').pathname];
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body ? `<!doctype html><title>R</title>${body}` : 'no');
  });
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const created = await createRuntime(DEFAULT_RUN_CONFIG.wait_policy);
  runtime = created.runtime; runtimeDir = created.dir;
});

after(async () => {
  await runtime?.close().catch(() => undefined);
  site?.closeAllConnections(); site?.close();
  try { rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* browser may hold a file */ }
});

/** Arm R on `path`; `change` runs between the two captures on the listed takes (the backend's test seam). */
async function fullAxWith(name: string, path: string, change: (page: Page) => Promise<unknown>, onTakes: number[]) {
  const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
  const page = await runtime.getPage(tab.id);
  const guard = await guardAttempt(page, [origin], { attempt_id: `att-${name}`, op: () => `att-${name}:1` });
  const backend = new WaymarkBackend(runtime, tab.id, page, agentActor(name), guard, { betweenCaptures: async take => { if (onTakes.includes(take)) await change(page); } });
  try {
    await runAs(agentActor(name), () => runtime.navigateAction(tab.id, 'url', `${origin}${path}`));
    return (await backend.fullAx()).reachability;
  } finally {
    await guard.release();
    await runtime.tabs('close', tab.id).catch(() => undefined);
  }
}

// Each change gives a new value every time it runs (a change that repeats the previous value is no change on take 2).
const next = `((window).__wmN = ((window).__wmN ?? 0) + 1)`;
const relabel = (page: Page) => page.evaluate(`document.getElementById('b').textContent = 'Cancel ' + ${next}`);
const retarget = (page: Page) => page.evaluate(`document.getElementById('l').setAttribute('href', '/two-' + ${next})`);
const rerole = (page: Page) => page.evaluate(`document.getElementById('b').setAttribute('role', ${next} % 2 ? 'link' : 'tab')`);
const editInPlace = (page: Page) => page.evaluate(`document.getElementById('b').firstChild.data = 'Cancel ' + ${next}`);
const tick = (page: Page) => page.evaluate(`document.getElementById('t').firstChild.data = 'clock ' + ${next}`);

test('review r8 §1: R: the same node relabelled in place between the captures, every take: not comparable, the ref named', async () => {
  const r = await fullAxWith('relabel-always', '/relabel', relabel, [1, 2]);
  assert.equal(r.same_entity, true, 'node identity alone sees nothing: the ref sits on the same node');
  assert.deepEqual([r.retaken, r.comparable], [true, false], JSON.stringify(r));
  assert.equal(r.semantic_changed_refs.length, 1, JSON.stringify(r));
});

test('review r8 §1: R: a link whose target changes, a role that changes, a text edited in place (characterData): not comparable', async () => {
  for (const [name, path, change] of [['href', '/link', retarget], ['role', '/relabel', rerole], ['chardata', '/text', editInPlace]] as const) {
    const r = await fullAxWith(`${name}-always`, path, change, [1, 2]);
    assert.deepEqual([r.same_entity, r.retaken, r.comparable], [true, true, false], `${name}: ${JSON.stringify(r)}`);
    assert.equal(r.semantic_changed_refs.length, 1, `${name}: ${JSON.stringify(r)}`);
  }
});

test('review r8 §1: R: a drift on the first take only is taken again once and is then comparable; no change is not retaken', async () => {
  const once = await fullAxWith('relabel-once', '/relabel', relabel, [1]);
  assert.deepEqual([once.retaken, once.comparable, once.semantic_changed_refs, once.document_version_changed], [true, true, [], false], JSON.stringify(once));
  const never = await fullAxWith('relabel-never', '/relabel', relabel, []);
  assert.deepEqual([never.retaken, never.comparable, never.semantic_changed_refs, never.document_version_changed], [false, true, [], false], JSON.stringify(never));
});

test('review r8 §1: R: the document changes elsewhere between the captures on every take (no ref touched): the version says so, not comparable', async () => {
  const r = await fullAxWith('tick-always', '/text', tick, [1, 2]);
  assert.deepEqual([r.same_entity, r.semantic_changed_refs, r.document_version_changed, r.retaken, r.comparable], [true, [], true, true, false], JSON.stringify(r));
  const once = await fullAxWith('tick-once', '/text', tick, [1]);
  assert.deepEqual([once.document_version_changed, once.retaken, once.comparable], [false, true, true], JSON.stringify(once));
});
