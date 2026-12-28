import assert from 'node:assert/strict';
import test from 'node:test';
import { graphicsReport, electronGraphics, watchGraphics } from '../src/browser/engine/graphics.js';

const card = { deviceString: 'Adapter', driverVersion: '12', driverDate: '2025-01-01', url: 'https://not-in-ledger.test/' };

test('#339: Electron records only an unexpected GPU loss; doctor counts seven days', async () => {
  const records: any[] = [];
  const log = { record: (e: unknown) => records.push(e), read: async (since: string, select: any) => records.filter(e => e.timestamp >= since && select(e)) } as any;
  const incident = { type: 'GPU', reason: 'crashed', exitCode: 34 };
  const stop = electronGraphics(log, async () => ({ gpuDevice: [card] }));
  await stop.gone({ ...incident, type: 'Utility' });
  await stop.gone({ ...incident, reason: 'clean-exit' });
  assert.equal(await graphicsReport(log), undefined);
  await stop.gone(incident);
  assert.equal(records.length, 1);
  assert.equal(records[0].detail.exitCode, 34);
  assert.doesNotMatch(JSON.stringify(records), /not-in-ledger/);
  records[0].timestamp = new Date().toISOString();
  assert.equal(await graphicsReport(log), undefined);
  records.push({ ...records[0] }, { ...records[0] }, { ...records[0], timestamp: '2000-01-01' });
  assert.deepEqual(await graphicsReport(log), { count: 3, days: 7, card: 'Adapter', driver: '12', date: '2025-01-01' });
  stop.close();
  await stop.gone(incident);
  assert.equal(records.length, 4);
});

test('#339: attached GPU pid changes once, a missing sample is not an exit, stop cancels sampling', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const ids = [1, 0, 1, 2, 2, 3];
  const entries: any[] = [];
  const browser = { newBrowserCDPSession: async () => ({
    send: async (method: string) => method === 'SystemInfo.getInfo' ? { gpu: { devices: [card] } } :
      { processInfo: [{ type: 'GPU', id: ids.shift() }] }, detach: async () => undefined
  }) };
  const stop = watchGraphics(browser as never, { record: (e: unknown) => entries.push(e) } as never);
  const turn = async () => new Promise(done => setImmediate(done));
  await turn();
  for (const count of [0, 0, 1, 1]) {
    t.mock.timers.tick(2000);
    await turn();
    assert.equal(entries.length, count);
  }
  stop();
  t.mock.timers.tick(2000);
  await turn();
  assert.deepEqual(ids, [3]);
  assert.equal(entries[0].detail.driver, '12');
});
