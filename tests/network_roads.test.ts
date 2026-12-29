import assert from 'node:assert/strict';
import test from 'node:test';
import { networkSettings } from '../src/core/networkSettings.js';
import { adaptersFor } from '../src/core/platform/routes.js';
import { carrier } from '../src/browser/network/roads.js';
import { clocks } from './fixtures/clocks.js';
import { clash, poolLab } from './fixtures/poolLab.js';

const host = { system: 'virtual0', virtual: true, physical: 'wifi0', interfaces: ['virtual0', 'wifi0'] };
test('split virtual routes take precedence even with a physical default (#387)', () => {
  const routes = [{ name: 'wifi0', prefix: '0.0.0.0/0', metric: 2 }];
  assert.equal(adaptersFor(routes, ['wifi0']).virtual, false);
  const split = ['128.0.0.0/1', '64.0.0.0/2', '32.0.0.0/3', '16.0.0.0/4', '8.0.0.0/5'];
  const result = adaptersFor(routes.concat(split.map(prefix => ({ name: 'virtual0', prefix, metric: 50 }))), ['wifi0']);
  assert.equal(result.system, 'virtual0');
  assert.equal(result.physical, 'wifi0');
  assert.equal(result.virtual, true);
  assert.match(carrier(result, ['system']).warning!, /virtual0/);
  assert.equal(carrier(result, ['direct']).warning, undefined);
  assert.equal(carrier(adaptersFor(routes, ['wifi0']), ['system']).warning, undefined);
  assert.throws(() => networkSettings({ underlay: 'anything' }));
});

test('health, routing, reload and restart distinguish roads to the same node (#387)', async t => {
  const settings = { nodes: [clash('alpha|one.example')], underlay: 'direct', profileUnderlays: { b: 'system' }, checkEgress: false };
  const lab = await poolLab(settings, [['a', 'alpha'], ['b', 'alpha']], { web: {}, adapters: async () => host,
    delays: (_, variant) => variant?.['interface-name'] === 'wifi0' ? 70 : 10 });
  t.after(() => lab.done());
  for (let turn = 0; turn < 3; turn++) {
    if (turn === 1) await lab.set({ ...settings, nodes: [clash('alpha|one.example', 'beta|two.example')] });
    if (turn === 2) lab.crash();
    await lab.pool.endpoint('a');
    await lab.pool.endpoint('b');
    assert.equal(lab.pool.nodes('a')[0].delay, 70);
    assert.equal(lab.pool.nodes('b')[0].delay, 10);
    assert.equal(lab.pool.path('a').adapter, 'wifi0');
    assert.equal(lab.pool.path('b').adapter, 'virtual0');
    assert.equal(lab.config().proxies?.filter(p => p.server === 'one.example').length, 2);
  }
  await lab.set({ ...settings, underlay: 'interface:missing' });
  assert.equal(lab.pool.selected('a'), 'REJECT');
  assert.deepEqual([lab.pool.path('a').waiting, lab.pool.path('a').held], [true, 'adapter']);
  assert.equal(lab.at('b'), 'alpha');
});

test('a look at the adapters that fails moves nobody', async t => {
  const clock = clocks(t);
  let busy = false;
  const lab = await poolLab({ nodes: [clash('alpha|one.example')], underlay: 'direct', checkEgress: false }, [['a', 'alpha']], { web: {}, delays: () => 10,
    adapters: async () => { if (busy) throw new Error('route.exe ran out of time'); return host; } });
  t.after(() => lab.done());
  await lab.pool.endpoint('a');
  for (busy of [true, false]) {
    clock.pass(60_000);
    await lab.pool.start();
    assert.deepEqual([lab.starts(), lab.at('a'), lab.pool.path('a').adapter], [1, 'alpha', 'wifi0'], busy ? 'while the computer is busy' : 'and after it');
  }
});
