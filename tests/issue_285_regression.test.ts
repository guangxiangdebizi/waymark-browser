import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NetStore } from '../src/audit/netlog/NetStore.js';
import { windowOf } from '../src/audit/netlog/query.js';
import { findRow, readBody, readRows } from '../src/audit/netlog/read.js';
import { hasBody, type ExchangeRow, type NewRow } from '../src/audit/netlog/rows.js';
import { installed, netRuntime, until } from './fixtures/netRuntime.js';

// #285: Chrome tells no end for an answer that the page does not read and that may not be stored, nor for what a document
// leaves behind. A row that waits for the end is then never written.
const WAYS = {
  read: `fetch('/api/read', { method: 'POST', body: 'one' }).then(r => r.text())`,
  xhr: `{ const x = new XMLHttpRequest(); x.open('POST', '/api/xhr'); x.send('one'); }`,
  beacon: `navigator.sendBeacon('/api/beacon', 'one')`,
  unread: `fetch('/api/unread', { method: 'POST', body: 'one' })`
};
async function quietSite() {
  const server = createServer((req, res) => {
    const path = req.url!.split('?')[0], head = { 'cache-control': 'no-store', 'content-type': 'application/json' };
    req.resume();
    if (path === '/' || path === '/next') { res.writeHead(200, { ...head, 'content-type': 'text/html' }); res.end(`<!doctype html><title>quiet</title><button id=go>Go on</button><script>go.onclick = () => { ${Object.values(WAYS).join(';')} }</script>`); return; }
    if (path === '/api/silent') return;
    if (path === '/api/stream') { res.writeHead(200, { ...head, 'content-type': 'text/event-stream' }); const more = setInterval(() => res.write('data: 1\n\n'), 100); res.on('close', () => clearInterval(more)); return; }
    if (path === '/api/late') { res.writeHead(200, head); res.write('{"a":'); setTimeout(() => res.end('1}'), 1200); return; }
    res.writeHead(path === '/api/refused' ? 403 : 200, head); res.end(path === '/api/refused' ? '{"why":"not today"}' : '{"ok":true}');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }) };
}

test('what a page sends is in the record whether or not it reads the answer (#285)', { timeout: 120_000, skip: !installed.length }, async t => {
  const site = await quietSite();
  t.after(() => site.close());
  const { runtime, log, open } = await netRuntime(t, config => { config.safety = { ...config.safety, mode: 'off' }; });
  const page = await open(`${site.url}/`), tab = runtime.livePage(page)!;
  const rows = async () => { await log.store.flush(); return (await readRows(log.root)).filter((row): row is ExchangeRow => row.k === 'x'); };
  const at = async (path: string) => (await rows()).filter(row => new URL(row.url).pathname === path);

  await t.test('all four ways of sending are there within a second, with the act that set them off', async () => {
    const act = await runtime.act({ page, kind: 'click', selector: '#go' } as never) as { traceId: string };
    await until(async () => (await Promise.all(Object.keys(WAYS).map(way => at(`/api/${way}`)))).every(found => found.length), 1500);
    for (const way of Object.keys(WAYS)) {
      const [row, ...more] = await at(`/api/${way}`);
      assert.deepEqual([row.method, row.status, more.length], ['POST', 200, 0], way);
      assert.ok(hasBody(row.body) && (await readBody(log.root, row.body))!.toString() === 'one', `${way}: what was sent`);
    }
    const { requests } = await runtime.record({ action: 'requests', id: act.traceId }) as { requests: Array<{ url: string; page: number }> };
    assert.deepEqual(Object.keys(WAYS).map(way => requests.filter(row => row.url.endsWith(`/api/${way}`)).length), [1, 1, 1, 1], 'found by the id of the act');
    assert.deepEqual(requests.filter(row => row.url.endsWith('/api/unread')).map(row => [row.page, 'unfinished' in row, 'unanswered' in row]), [[page, true, false]]);
  });

  await t.test('what a refused request said is kept although the page did not read it', async () => {
    await tab.evaluate(`void fetch('/api/refused')`);
    const [row] = await until(async () => { const found = await at('/api/refused'); return found.length && found; }, 2000);
    assert.equal(row.status, 403);
    assert.ok(hasBody(row.answer) && (await readBody(log.root, row.answer))!.toString() === '{"why":"not today"}');
  });

  await t.test('an end that comes later completes the row', async () => {
    await tab.evaluate(`void fetch('/api/late').then(r => r.text())`);
    const [first] = await until(async () => { const found = await at('/api/late'); return found.length && found; }, 2000);
    assert.equal(first.open, true);
    const [done, ...more] = await until(async () => { const found = await at('/api/late'); return !found[0].open && found; }, 4000);
    assert.deepEqual([done.id, more.length, done.at], [first.id, 0, first.at]);
    assert.ok(done.ms! >= 1000 && done.bytes);
    assert.deepEqual(await findRow(log.root, first.id), done);
  });

  await t.test('a stream is one row, and what was still waited for as the page was left has one too', async () => {
    await tab.evaluate(`void new EventSource('/api/stream'); void fetch('/api/silent')`);
    await until(async () => (await at('/api/stream')).length, 2000);
    assert.deepEqual([(await at('/api/stream')).length, (await at('/api/silent')).length], [1, 0]);
    await tab.goto(`${site.url}/next`);
    const [silent, ...more] = await until(async () => { const found = await at('/api/silent'); return found.length && found; }, 2000);
    assert.deepEqual([silent.open, silent.status, more.length, (await at('/api/stream')).length], [true, undefined, 0, 1]);
    assert.equal((await at('/next')).filter(row => !row.open).length, 1, 'the new document is no request that was left behind');
  });
});

test('a row that ends in a later segment is found once, as it ended (#285)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-285-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = { enabled: true, retentionDays: 14, maxMb: 512, maxBodyKb: 256, keepSignedIn: [] } as never;
  const first = new NetStore(root, () => settings), later = new NetStore(root, () => settings), at = Date.now();
  const row = { k: 'x', at, profile: 'anon', from: 'page', type: 'Fetch', method: 'POST', url: 'https://a.test/api' } as NewRow;
  const id = first.append({ ...row, open: true } as NewRow), other = first.append({ ...row, url: 'https://a.test/left', open: true } as NewRow);
  await first.flush();
  later.append({ ...row, id, status: 200 } as NewRow);
  await later.flush();
  const rows = await readRows(root) as ExchangeRow[];
  assert.deepEqual(rows.map(item => [item.id, item.status, item.open]).sort(), [[id, 200, undefined], [other, undefined, true]].sort());
  assert.equal((await findRow(root, id) as ExchangeRow).status, 200);
  assert.equal((await findRow(root, other) as ExchangeRow).open, true);
});

test('the call an action was part of is not the next action (#285)', () => {
  const at = Date.parse('2026-01-01T00:00:10.000Z'), event = (offset: number, durationMs?: number) => ({ timestamp: new Date(at + offset).toISOString(), ...(durationMs === undefined ? {} : { durationMs }) }) as never;
  // The click took 1.1 s; its MCP call, noted 60 ms later, took 1.3 s and so began before it.
  assert.deepEqual(windowOf(event(0, 1100), [event(60, 1300), event(200)]), { since: at - 1100, until: at + 10_000 });
  assert.equal(windowOf(event(0, 1100), [event(60, 1300), event(5000, 1000), event(9000, 500)]).until, at + 4000);
});
