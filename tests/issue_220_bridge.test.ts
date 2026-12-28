import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { proxyPlan } from '../src/profiles.js';

test('the bridge has room for what every profile\'s browser may open, and a set number is in force at once', async t => {
  let set: number | undefined;
  const pool = new ProxyBridgePool({ maxActiveConnections: () => set });
  t.after(() => pool.closeAll());
  assert.equal(pool.connectionLimit(), 512);
  const plan = proxyPlan({ proxy: { default: 'http://u:p@127.0.0.1:9' } }, 'default');
  for (let i = 0; i < 10; i++) await pool.ensurePort(`p${i}`, plan);
  assert.equal(pool.connectionLimit(), 5120);
  await pool.closeProfile('p9');
  assert.equal(pool.connectionLimit(), 4608);
  set = 5;
  assert.equal(pool.connectionLimit(), 5);
  set = 0;
  assert.equal(pool.connectionLimit(), Infinity);
});

test('network.maxBridgeConnections is a whole number from 0 on, without an upper limit', () => {
  assert.equal(networkSettings({ maxBridgeConnections: 100_000 }).maxBridgeConnections, 100_000);
  assert.equal(networkSettings({ maxBridgeConnections: 0 }).maxBridgeConnections, 0);
  assert.equal('maxBridgeConnections' in networkSettings({}), false);
  for (const wrong of [-1, 1.5, '5']) assert.throws(() => networkSettings({ maxBridgeConnections: wrong }), /network\.maxBridgeConnections/);
});
