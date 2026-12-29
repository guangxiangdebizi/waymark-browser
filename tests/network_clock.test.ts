import assert from 'node:assert/strict';
import test from 'node:test';
import { systemProxyFor } from '../src/browser/network/systemProxy.js';
import { clocks } from './fixtures/clocks.js';
import { clash, poolLab } from './fixtures/poolLab.js';

/** Somebody corrects the clock of a computer that thought it was later, as it happens after a start with two systems on it. */
const BACK = -5 * 3_600_000, FEED = 'https://provider.example/feed';

test('a clock that is set back does not stop the pool from looking at its lists, its nodes and the network', async t => {
  const clock = clocks(t), cable = { interfaces: ['wifi', 'cable'], physical: 'cable' }, web = { [FEED]: clash('old|one.example') };
  let adapters: { interfaces: string[]; physical: string } = { interfaces: ['wifi'], physical: 'wifi' };
  const lab = await poolLab({ subscriptions: [FEED], underlay: 'direct', checkEgress: false }, [['a', 'auto']], { web, delays: () => 10, adapters: async () => adapters, times: { refreshMs: 60_000 } });
  t.after(() => lab.done());
  await lab.pool.endpoint('a');
  await lab.settled();
  assert.deepEqual([lab.pool.path('a').adapter, lab.at('a')], ['wifi', 'old']);

  clock.set(BACK);
  adapters = cable;
  web[FEED] = clash('old|one.example', 'new|two.example');
  clock.pass(61_000);
  const checked = lab.checked.length;
  await lab.pool.start();
  await lab.settled();
  assert.equal(lab.pool.path('a').adapter, 'cable', 'the road follows the network');
  assert.deepEqual(lab.pool.nodes().map(({ name }) => name), ['old', 'new'], 'the subscription is read when it is due');
  assert.deepEqual([...new Set(lab.checked.slice(checked))].sort(), ['new', 'old'], 'and every node is asked again');
  const { checkedAt } = lab.pool.nodes()[0];
  assert.ok(Math.abs(Date.now() - Date.parse(checkedAt!)) < 5000, `${checkedAt}: said in the time the clock shows now`);
});

test('a clock that is set back does not hold on to a system proxy that is gone', async t => {
  const clock = clocks(t), { platform } = process, before = process.env.http_proxy;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.after(() => { Object.defineProperty(process, 'platform', { value: platform }); if (before === undefined) delete process.env.http_proxy; else process.env.http_proxy = before; });
  const answer = async (port: number) => { process.env.http_proxy = `http://127.0.0.1:${port}`; return await systemProxyFor('http://site.example/'); };
  assert.equal(await answer(7001), 'PROXY 127.0.0.1:7001');
  clock.set(BACK);
  clock.pass(3000);
  assert.equal(await answer(7002), 'PROXY 127.0.0.1:7002');
});
