import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { RuntimeCollectPage } from '../src/ecosystem/collect/page.js';
import type { Look } from '../src/ecosystem/collect/read.js';

const url = 'https://reader.example/list';
const request = (kind: string, path: string) => ({ resourceType: () => kind, url: () => new URL(path, url).href, isNavigationRequest: () => kind === 'document' });
const answer = (body: () => Promise<string>) => ({ request: () => request('fetch', '/items'), url: () => new URL('/items', url).href, text: body });

async function look(start: (events: EventEmitter) => void, extra: Partial<Look> = {}) {
  const events = new EventEmitter(), page = Object.assign(events, { mainFrame: () => 1, url: () => url, title: () => '', evaluate: async () => 'complete', content: () => '' });
  const runtime = { getPage: () => page, navigateAction: async () => { start(events); return {}; }, read: () => ({}) };
  const reader = new RuntimeCollectPage(runtime as never, {} as never, 1, true);
  const seen = await reader.look({ url, timeoutMs: 14000, places: [{ place: { response: '/items' }, fields: {} }], refusals: [],
    enough: now => Boolean(now.held[0]?.data?.length), ...extra });
  assert.deepEqual(events.eventNames(), []);
  if (extra.timeoutMs === 100) assert.equal(seen.waitedFor, 'requests');
  return seen.held[0]?.data?.flat();
}

test('a quiet loaded document is not the end while the site is still working (#377)', async () => {
  const unrelated = look(events => {
    events.emit('request', request('fetch', '/heartbeat'));
    events.emit('request', request('eventsource', '/events'));
    events.emit('request', request('ping', '/items'));
    setTimeout(() => events.emit('response', answer(async () => '[0]')), 9100);
  });
  const pending = look(events => {
    const script = request('script', '/app.js');
    events.emit('request', script);
    setTimeout(() => { events.emit('requestfinished', script); events.emit('response', answer(async () => '["script"]')); }, 9100);
  });
  const body = look(events => events.emit('response', answer(() => new Promise(resolve => setTimeout(() => resolve('["body"]'), 9100)))));
  const expected = look(events => {
    setTimeout(() => events.emit('response', answer(async () => '["late"]')), 9100);
  }, { waitForAnswer: true });
  assert.deepEqual(await unrelated, []);
  assert.deepEqual(await Promise.all([pending, body, expected]), [['script'], ['body'], ['late']]);
});

test('an answer ends the wait even with an outstanding site script; the hard deadline still wins', async () => {
  const begin = Date.now();
  assert.deepEqual(await look(events => {
    events.emit('request', request('script', '/other'));
    events.emit('response', answer(async () => '[1]'));
  }, { waitForAnswer: true }), [1]);
  assert.deepEqual(await look(events => events.emit('request', request('fetch', '/items')), { timeoutMs: 100, waitForAnswer: true }), []);
  assert.ok(Date.now() - begin < 5000);
});

test('a two-page request keeps the third prefetched answer out of the rows (#376)', async () => {
  const { works, prefetch } = JSON.parse(readFileSync(new URL('./fixtures/music-answer.json', import.meta.url), 'utf8'));
  const data = await look(events => {
    for (const body of [works, ...prefetch]) events.emit('response', answer(async () => JSON.stringify(body)));
  }, { cursor: { next: 'cursor', more: 'has_more' }, pages: 2 });
  assert.deepEqual(data, [works, prefetch[0]]);
});

test('a public post id beyond the safe integer range reaches the pack unchanged (#345)', async () => {
  assert.deepEqual(await look(events => events.emit('response', answer(async () => '[{"id":2119496449226569217,"count":4}]'))),
    [{ id: '2119496449226569217', count: 4 }]);
});

test('a same-address reload drops bodies from the document it replaced', async () => {
  assert.deepEqual(await look(events => {
    events.emit('response', answer(async () => '[1]'));
    events.emit('request', { ...request('document', '/list'), frame: () => 1 });
    events.emit('response', answer(async () => '[2]'));
  }), [2]);
});
