import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { siteReport } from '../src/audit/netlog/analyze.js';
import { NetStore } from '../src/audit/netlog/NetStore.js';
import type { ExchangeRow, NetRow, VisitRow } from '../src/audit/netlog/rows.js';
import { netlogSettings } from '../src/core/netlogOptions.js';
import { removeDir } from './fixtures/removeDir.js';

const visit = (id: string, userAgent: string): VisitRow => ({ k: 'v', id, at: 1, profile: 'anon', url: 'https://site.test/', device: { userAgent } });
const post = (id: string, visit?: string): ExchangeRow => ({
  k: 'x', id, at: 2, visit, profile: 'anon', from: 'page', type: 'Fetch', method: 'POST', url: 'https://site.test/items/' + id
});

test('a site report attributes interleaved requests to the device of each visit and groups identical devices in visit order', async () => {
  const sent = { 'X-App': 'Beta Browser' };
  const rows: NetRow[] = [
    { ...post('1', 'b'), sent }, { ...post('2', 'b'), sent }, { ...post('3', 'b'), sent },
    { ...post('4', 'a'), sent: { 'X-App': 'Alpha Browser' } }, { ...post('5', 'c'), sent: { 'X-App': 'Alpha Browser' } },
    { ...post('6', 'a'), method: 'GET', url: 'https://site.test/find?agent=Alpha+Browser', sent },
    { ...post('7', 'b'), method: 'GET', url: 'wss://site.test/live', type: 'WebSocket', sent },
    { ...post('8'), sent }, post('9', 'a'),
    visit('a', 'Alpha Browser'), visit('b', 'Beta Browser'), visit('c', 'Alpha Browser')
  ];
  const report = await siteReport('', 'site.test', rows);
  assert.deepEqual([report.visits, report.requests], [3, 9]);
  assert.deepEqual(report.receivers, [
    { to: 'site.test/items/:id', times: 6, sentBytes: 0, form: 'none' },
    { to: 'site.test/live', times: 1, sentBytes: 0, form: 'none' }
  ]);
  assert.deepEqual(report.shown, [
    { what: 'userAgent', to: 'site.test/items/:id', in: 'header X-App', times: 2 },
    { what: 'userAgent', to: 'site.test/find', in: 'address agent', times: 1 },
    { what: 'userAgent', to: 'site.test/items/:id', in: 'header X-App', times: 3 },
    { what: 'userAgent', to: 'site.test/live', in: 'header X-App', times: 1 }
  ]);
});

test('fields and scripts stop at the display limits while sizes, matches and opaque bodies still count', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-report-'));
  t.after(() => removeDir(root));
  const store = new NetStore(root, () => netlogSettings({}));
  const fields = Array.from({ length: 65 }, (_, i) => 'f' + i);
  const text = Buffer.from(JSON.stringify(Object.fromEntries(fields.map(key => [key, 'Test Browser']))));
  const body = await store.body(text, { text: true }), binary = await store.body(Buffer.alloc(16), { text: false });
  await store.flush();
  const rows: NetRow[] = [visit('v', 'Test Browser')];
  for (let n = 0; n < 7; n++) rows.push({ ...post(String(n), 'v'), body, by: 'script' + n });
  rows.push({ ...post('7', 'v'), body: binary }, { ...post('8', 'v'), body: { size: 3, dropped: 'gone' } });
  const report = await siteReport(root, 'site.test', rows);
  assert.deepEqual(report.receivers, [{
    to: 'site.test/items/:id', times: 9, sentBytes: 7 * text.length + 16 + 3, form: 'mixed', notKept: 1,
    fields: fields.slice(0, 60), by: ['script0', 'script1', 'script2', 'script3', 'script4']
  }]);
  assert.deepEqual(report.shown, fields.map(key => ({ what: 'userAgent', to: 'site.test/items/:id', in: 'body ' + key, times: 7 })));
});

test('visits are indexed once even when many requests use the same device', async () => {
  const rows: NetRow[] = [];
  let lookups = 0;
  for (let i = 0; i < 8; i++) {
    const row = visit(String(i), 'Test Browser');
    rows.push({ ...row, get device() { lookups++; return row.device; } });
  }
  for (let i = 0; i < 100; i++) rows.push({ ...post(String(i), String(i % 8)), sent: { 'X-App': 'Test Browser' } });
  const report = await siteReport('', 'site.test', rows);
  assert.equal(report.shown[0].times, 100);
  assert.ok(lookups <= 2 * report.visits, `looked up devices ${lookups} times for ${report.visits} visits`);
});

test('#440 a body whose bytes were not kept is neither readable nor empty', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-report-'));
  t.after(() => removeDir(root));
  const store = new NetStore(root, () => netlogSettings({}));
  const read = await store.body(Buffer.from('{"a":"b"}'), { text: true }), opaque = await store.body(Buffer.alloc(16), { text: false });
  await store.flush();
  const gone = { size: 3, dropped: 'gone' as const }, missingPack = { ...read, seg: 'not-there' } as typeof read;
  const formOf = async (...bodies: Array<ExchangeRow['body']>) => {
    const { receivers: [{ form, notKept, sentBytes }], notes } = await siteReport(root, 'site.test', bodies.map((body, at) => ({ ...post(String(at)), sent: {}, body })));
    return { form, notKept, sentBytes, told: notes.some(note => /was not kept/.test(note)) };
  };
  assert.deepEqual(await formOf(gone, gone), { form: 'not_kept', notKept: 2, sentBytes: 6, told: true });
  assert.deepEqual(await formOf(missingPack), { form: 'not_kept', notKept: 1, sentBytes: 9, told: true });
  assert.deepEqual(await formOf(undefined, { size: 0, dropped: 'gone' }), { form: 'none', notKept: undefined, sentBytes: 0, told: false });
  assert.deepEqual(await formOf(read, gone), { form: 'readable', notKept: 1, sentBytes: 12, told: true });
  assert.deepEqual(await formOf(opaque, gone), { form: 'unreadable', notKept: 1, sentBytes: 19, told: true });
  assert.deepEqual(await formOf(read, opaque), { form: 'mixed', notKept: undefined, sentBytes: 25, told: false });
});
