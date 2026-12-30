import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { NetLog } from '../src/audit/netlog/netlog.js';
import { findRow, readRows } from '../src/audit/netlog/read.js';
import type { ExchangeRow } from '../src/audit/netlog/rows.js';
import { RecorderTap } from '../src/browser/netlog/Recorder.js';
import { followTabs, tellOwner } from '../src/browser/netlog/tabs.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// #507: a page is often recorded before anybody can say whose tab it is in. What belongs to nobody has to stay so.
function browser(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'wm-owner-')), log = new NetLog({ audit: { directory }, profiles: {} } as AppConfig);
  t.after(async () => { await log.store.flush(); removeDir(directory); });
  const tabs = { pageTargets: new Map<number, string>(), tabOwnership: new Map<number, { taskId?: string }>(), audit: { record: () => undefined } as never };
  followTabs(log, tabs);
  const tap = new RecorderTap(log, { engine: 'chromium', profile: 'default' }).connect(async () => ({}));
  tap.attached('page', { type: 'page', targetId: 'T', url: 'about:blank' });
  const ask = async (name: string) => {
    tap.event('page', 'Network.requestWillBeSent', { requestId: name, loaderId: 'L', request: { method: 'GET', url: `https://example.test/${name}` }, type: 'Fetch' });
    tap.event('page', 'Network.responseReceived', { requestId: name, response: { status: 200, mimeType: 'application/json' } });
    tap.event('page', 'Network.loadingFinished', { requestId: name, timestamp: 1, encodedDataLength: 2 });
    await setImmediate(); await setImmediate();
  };
  const seen = async () => { await log.store.flush(); return (await readRows(log.root) as ExchangeRow[]).reverse(); };
  return { log, tabs, tap, ask, whose: async () => (await seen()).map(({ url, tab, task }) => [url.split('/').at(-1), tab, task]), seen, numbered: () => { tabs.pageTargets.set(7, 'T'); tellOwner(log, tabs, 7); }, given: (taskId?: string) => { tabs.tabOwnership.set(7, taskId ? { taskId } : {}); tellOwner(log, tabs, 7); } };
}

for (const last of ['number', 'owner'] as const) test(`#507 what a new tab asked for before its ${last} was known is its task's, once and under the same id`, async t => {
  const tab = browser(t);
  await tab.ask('early');
  if (last === 'number') tab.given('agent'); else tab.numbered();
  await tab.ask('between');
  const before = (await tab.seen()).map(({ id }) => id);
  if (last === 'number') tab.numbered(); else tab.given('agent');
  await tab.ask('later');
  assert.deepEqual(await tab.whose(), [['early', 7, 'agent'], ['between', 7, 'agent'], ['later', 7, 'agent']]);
  assert.deepEqual((await tab.seen()).map(({ id }) => id).slice(0, 2), before);
  assert.equal((await findRow(tab.log.root, before[0]))?.task, 'agent', 'asked for by its id as well');
});

test('#507 what a person did in a tab stays nobody\'s when an agent has it later', async t => {
  const tab = browser(t);
  tab.given('first'); tab.numbered();
  tab.given(undefined);
  await tab.ask('person');
  tab.given('second');
  await tab.ask('agent');
  assert.deepEqual(await tab.whose(), [['person', 7, undefined], ['agent', 7, 'second']]);
});

test('#507 a tab that nobody claims while it opens is not claimed afterwards', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tab = browser(t);
  tab.numbered();
  await tab.ask('person');
  t.mock.timers.tick(60_000);
  t.mock.timers.reset();
  tab.given('agent');
  await tab.ask('agent');
  assert.deepEqual(await tab.whose(), [['person', 7, undefined], ['agent', 7, 'agent']]);
  tab.tap.closed();
  assert.equal(tab.log.ownerKnown.size, 0, 'a browser that is gone is not told of tabs');
});
