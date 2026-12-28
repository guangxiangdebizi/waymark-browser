import test from 'node:test';
import assert from 'node:assert/strict';
import { networkAction } from '../src/browser/network/poolActions.js';
import { networkSettings } from '../src/core/networkSettings.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { clash, poolLab, waitFor } from './fixtures/poolLab.js';
import { ProbeGate, RoadControl } from '../src/browser/network/healthJobs.js';

test('a 70% dead list does not throttle a healthy line; control slowdown is reversible (#390)', async () => {
  const gate = new ProbeGate(() => 12), control = new RoadControl(gate);
  const slots = Array(gate.capacity).fill(0);
  let dead = 0;
  for (let i = 0; i < 848; i++) {
    const time = i % 10 < 7 ? null : 100;
    if (!time) dead++;
    const slot = slots.indexOf(Math.min(...slots.slice(0, gate.concurrency)));
    slots[slot] += time ?? 4000;
    await control.sample(String(i), time, async () => { slots[slot] += 100; return 100; });
  }
  assert.ok(Math.max(...slots) <= 1.2 * dead * 4000 / gate.capacity);
  for (let i = 0; i < 24; i++) await control.sample('dead', null, async () => 800);
  assert.ok(gate.concurrency < gate.capacity);
  for (let i = 0; i < 200; i++) await control.sample('dead', null, async () => 100);
  assert.equal(gate.concurrency, gate.capacity);
});

const feed = 'https://fixture.example/feed';
const settings = { subscriptions: [feed], testConcurrency: 3, checkEgress: false };
function caller(pool: unknown) {
  const state = { config: { profiles: {}, network: networkSettings(settings) }, assertNotPaused() {}, pool } as RuntimeState;
  return (action: string, args = {}) => networkAction(state, { action, ...args }) as Promise<any>;
}

test('848 nodes: job precedes startup, coalesces and exposes a final generation (#390)', async t => {
  let busy = 0, peak = 0;
  const lab = await poolLab(settings, [], {
    web: { [feed]: clash(...Array.from({ length: 848 }, (_, i) => 'node' + i + '|n' + i + '.example')) },
    takes: () => { peak = Math.max(peak, ++busy); return 2; }, delays: () => { busy--; return 20; }
  });
  t.after(() => lab.done());
  const ask = caller(lab.pool), start = Date.now();
  const { job } = await ask('test');
  assert.ok(job?.id && Date.now() - start < 1000);
  assert.equal((await ask('test')).job.id, job.id);
  await assert.rejects(ask('test', { region: 'US' }), /already/);
  await waitFor(() => lab.checked.length >= 30, 'first results', 10000);
  const { job: progress } = await ask('status');
  assert.equal(progress.total, 848);
  assert.ok(progress.done > 0 && progress.done < progress.total);
  const rows = (await ask('nodes', { limit: 848 })).nodes;
  assert.ok(rows.some((n: any) => n.freshness === 'fresh') && rows.some((n: any) => n.freshness === 'pending'));
  await waitFor(() => lab.pool.jobs.status()?.state === 'complete', 'job', 30000);
  const end = await ask('status');
  assert.equal(end.job.done, 848);
  assert.equal(end.alive, 848);
  assert.ok(peak <= 3, String(peak));
  await ask('test');
  assert.ok((await ask('nodes', { alive: true })).nodes.some((n: any) => n.freshness === 'previous'));
  lab.crash();
  await waitFor(() => lab.pool.jobs.status()?.state === 'interrupted', 'crash');
});

test('startup failure ends the job without leaking a subscription (#390)', async t => {
  assert.throws(() => networkSettings({ testConcurrency: 0 }));
  const lab = await poolLab(settings, [], { web: {} });
  t.after(() => lab.done());
  const ask = caller(lab.pool);
  await ask('test');
  await waitFor(() => lab.pool.jobs.status()?.state === 'failed', 'failure');
  assert.ok(!(await ask('status')).job.error.includes(feed));
});
