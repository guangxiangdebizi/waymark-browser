import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { createWorkerPort } from '../src/browser/shard/workerPort.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { NavigationService } from '../src/browser/session/NavigationService.js';
import { ActivityClock } from '../src/browser/hygiene/ActivityClock.js';

function fixture() {
  const pages = new Map<number, Page>();
  const s = {
    pages, titles: new Map(), pageProfiles: new Map(), openers: new Map(), lazyTabs: new Map(),
    parked: new Map(), externalEngines: { engineOf: () => undefined }, profileOf: async () => 'default',
    held: () => false, observedAt: new ActivityClock()
  } as unknown as RuntimeState;
  function add(id: number, title: () => Promise<string>) {
    const page = { isClosed: () => false, url: () => 'https://example.test/' + id, title } as Page;
    pages.set(id, page);
    return page;
  }
  return { s, add, worker: createWorkerPort(s), nav: new NavigationService(s, {} as never) };
}

test('a shard table waits one budget, not one per stalled page; concurrent lists share title probes', async () => {
  const { s, add, worker, nav } = fixture();
  const blocked = Promise.withResolvers<string>();
  let calls = 0;
  for (let id = 1; id <= 8; id++) {
    s.titles.set(id, 'cached-' + id);
    add(id, () => { calls++; return blocked.promise; });
  }
  add(9, async () => 'live');
  const keepAlive = new AbortController();
  const deadline = delay(1400, 'late', { signal: keepAlive.signal }).catch(() => 'aborted');
  try {
    const tables = Promise.all([worker.tabs(), worker.tabs(), nav.listPages()]);
    const result = await Promise.race([tables, deadline]);
    assert.ok(typeof result !== 'string', 'eight blocked tabs must not cost eight timeouts');
    for (const table of result) {
      assert.deepEqual(table.map(t => t.id), [1,2,3,4,5,6,7,8,9]);
      assert.equal(table[0].title, 'cached-1');
      assert.equal(table.at(-1)?.title, 'live');
    }
    await worker.tabs();
    assert.equal(calls, 8, 'a client timeout does not cancel a pending Playwright command');
  } finally {
    blocked.resolve('late');
    keepAlive.abort();
  }
  await Promise.resolve();
  assert.equal(s.titles.get(1), 'cached-1', 'a timed-out answer must not mutate the cache');
  assert.equal((await worker.tabs())[0].title, 'late', 'a recovered renderer is probed again');
});

test('shard replies keep lazy pages asleep, retain failed titles and use live ownership at send time', async () => {
  const { s, add, worker } = fixture();
  let lazyReads = 0;
  add(1, async () => { lazyReads++; return 'wrong'; });
  s.lazyTabs.set(1, { id: 1, title: 'saved', url: 'https://example.test/saved' });
  s.pageProfiles.set(1, 'work');
  add(2, async () => { throw new Error('gone'); });
  s.titles.set(2, 'fallback');
  const pending = Promise.withResolvers<string>();
  add(3, () => pending.promise);
  add(4, () => pending.promise);
  const reply = worker.tabs();
  s.pages.delete(3);
  add(4, async () => 'replacement');
  s.titles.set(4, 'new');
  s.openers.set(4, { agent: 'agent', taskId: 'new-task' } as never);
  pending.resolve('obsolete');
  const tabs = await reply;
  assert.equal(lazyReads, 0);
  assert.deepEqual(tabs.map(tab => [tab.id, tab.title]), [[1,'saved'], [2,'fallback'], [4,'new']]);
  assert.equal(tabs[0].lazy, true);
  assert.equal(tabs[0].profile, 'work');
  assert.equal(tabs[0].url, 'https://example.test/saved');
  assert.equal(tabs[2].opener?.taskId, 'new-task');
  assert.equal(s.titles.has(3), false);
});

test('a navigation starts its own probe and a late title cannot overwrite it', async () => {
  const { s, add, worker, nav } = fixture();
  const old = Promise.withResolvers<string>();
  let url = 'https://example.test/start', calls = 0;
  const page = add(1, () => ++calls === 1 ? old.promise : Promise.resolve('arrived'));
  page.url = () => url;
  await nav.listPages(true);
  assert.equal(calls, 0, 'a cached list must not wake a renderer');
  const first = worker.tabs();
  url = 'https://example.test/destination';
  assert.equal((await nav.listPages())[0].title, 'arrived');
  old.resolve('old');
  assert.equal((await first)[0].title, 'arrived');
  assert.equal(s.titles.get(1), 'arrived');
});
