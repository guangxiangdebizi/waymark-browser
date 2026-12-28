import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { NetLog } from '../src/audit/netlog/netlog.js';
import { readRows } from '../src/audit/netlog/read.js';
import { RecorderTap } from '../src/browser/netlog/Recorder.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

for (const end of ['navigation', 'detach', 'disconnect', 'store full']) test(`a late answer is counted on its own visit after ${end}`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wm-visit-'));
  const log = new NetLog({ audit: { directory }, profiles: { anon: { cookies: { anonymous: true } } } } as AppConfig);
  t.after(async () => { await log.store.flush(); removeDir(directory); });
  const receipts: Array<Parameters<NonNullable<NetLog['onKept']>>[0]> = [];
  log.onKept = receipt => receipts.push(receipt);
  log.tabOf = () => ({ tab: 7 });
  log.rules.add({ id: 'local', profile: 'anon', hosts: ['example.test'], types: ['json'], until: Date.now() + 60_000, maxBytes: 100, maxVisitBytes: 2 });
  if (end === 'store full') t.mock.method(log.store, 'body', async () => ({ size: 2, dropped: 'store_full' }));
  const started = Promise.withResolvers<void>(), slow = Promise.withResolvers<{ body: string }>();
  const tap = new RecorderTap(log, { engine: 'chromium', profile: 'anon' }).connect(async (method, params) => {
    if (method === 'Network.getResponseBody' && params.requestId === 'first') { started.resolve(); return slow.promise; }
    return { body: '{}' };
  });
  tap.attached('page', { type: 'page', targetId: 'tab', url: 'about:blank' });
  const visit = (loaderId: string) => {
    const frame = { id: 'tab', loaderId }, request = { method: 'GET', url: 'https://example.test/' + loaderId };
    tap.event('page', 'Network.requestWillBeSent', { requestId: 'doc-' + loaderId, frameId: frame.id, loaderId, request, type: 'Document' });
    tap.event('page', 'Page.frameNavigated', { frame });
    tap.event('page', 'Network.requestWillBeSent', { requestId: loaderId, loaderId, request, type: 'Fetch' });
    tap.event('page', 'Network.responseReceived', { requestId: loaderId, response: { status: 200, mimeType: 'application/json' } });
    tap.event('page', 'Network.loadingFinished', { requestId: loaderId, timestamp: 1, encodedDataLength: 2 });
  };
  visit('first');
  await started.promise;
  if (end === 'navigation') visit('second');
  else if (end === 'detach' || end === 'store full') tap.detached('page');
  else tap.closed();
  await setImmediate();
  slow.resolve({ body: '{}' });
  await setImmediate();
  await log.store.flush();
  if (end === 'navigation') tap.detached('page');
  tap.closed();
  await log.store.flush();
  const rows = await readRows(log.root);
  const visits = rows.filter(row => row.k === 'v').map(row => row.id).sort();
  assert.equal(visits.length, end === 'navigation' ? 2 : 1);
  assert.deepEqual(receipts.map(item => item.visit).sort(), visits);
  for (const receipt of receipts) assert.deepEqual([receipt.tab, receipt.answers, receipt.bytes, receipt.notKept], end === 'store full' ? [7, 0, 0, 1] : [7, 1, 2, 0]);
});
