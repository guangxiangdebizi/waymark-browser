import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { clocks } from './fixtures/clocks.js';
import { clash, poolLab, type PoolLab } from './fixtures/poolLab.js';

// The line of a computer is gone for some seconds every day: after it woke up, when the router dials in again.

const three = [clash('US 1|one.example', 'US 2|two.example', 'US 3|three.example')], speed: Record<string, number> = { 'US 1': 10, 'US 2': 20, 'US 3': 30 };
const adapters = async () => ({ interfaces: ['wifi', 'vpn'], physical: 'wifi', system: 'vpn', virtual: true });
/** So many checks fail, whichever node they ask. */
function line() {
  const state = { down: 0, dead: '' };
  return Object.assign(state, { delays: (name: string) => state.down-- > 0 || name === state.dead ? undefined : speed[name] } satisfies Partial<PoolLab>);
}

for (const [how, selector, settings] of [['a region', 'region:US', {}], ['its node and failover', 'US 1', { failover: 'same-region' }]] as const) {
  test(`an account given ${how} keeps its exit when the line of the computer was gone for a moment`, async t => {
    const outage = line(), lab = await poolLab({ nodes: three, checkEgress: false, ...settings }, [['account', selector]], { web: {}, delays: outage.delays });
    t.after(() => lab.done());
    await lab.pool.endpoint('account');
    await lab.settled();
    for (const failing of [1, 2, 3]) {
      outage.down = failing;
      await lab.pool.start();
      assert.equal(lab.at('account'), 'US 1', `${failing} checks failed, then all nodes answered, this one as well`);
    }
    outage.dead = 'US 1';
    await lab.pool.start();
    assert.equal(lab.at('account'), 'US 2', 'a node that does not answer while others do is left');
  });
}

test('one failed check does not cut off an account that goes around the VPN', async t => {
  const outage = line(), lab = await poolLab({ nodes: [clash('US 1|one.example')], underlay: 'direct', checkEgress: false }, [['account', 'US 1']], { web: {}, adapters, delays: outage.delays });
  t.after(() => lab.done());
  await lab.pool.endpoint('account');
  await lab.settled();
  lab.told.length = 0;
  outage.down = 1;
  await lab.pool.start();
  assert.deepEqual([lab.at('account'), lab.told], ['US 1', []], 'its port is not touched');
  assert.equal(lab.pool.path('account').held, 'node', 'and the console says that the node did not answer');
});

test('with rules a page loads again as soon as the line is back', async t => {
  const clock = clocks(t), outage = line(), doors = new Set<http.Server>();
  const lab = await poolLab({ nodes: [clash('US 1|one.example')], rules: [{ underlay: 'direct', when: { domainSuffix: ['bank.test'] } }], checkEgress: false }, [['account', 'US 1']], {
    web: {}, adapters, delays: outage.delays,
    started: async ({ listenerPorts = [] }) => { for (const port of listenerPorts) { const door = http.createServer((_req, res) => res.end('page')); doors.add(door); await new Promise<void>(resolve => door.listen(port, '127.0.0.1', resolve)); } }
  });
  t.after(async () => { for (const door of doors) { door.close(); door.closeAllConnections(); } await lab.done(); });
  const port = await lab.pool.endpoint('account');
  const load = () => new Promise<string>((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: 'http://shop.test/', agent: false }, res => { let body = ''; res.on('data', part => { body += part; }).on('end', () => resolve(`${res.statusCode} ${body}`)); }).on('error', reject); });
  await lab.settled();
  assert.equal(await load(), '200 page');
  outage.down = 2;
  await lab.pool.start();
  assert.equal(await load(), '503 ', 'the node was asked just now');
  clock.pass(6000);
  assert.equal(await load(), '200 page', 'and is asked again for the next page, not in a minute');
});
