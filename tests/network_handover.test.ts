import test from 'node:test';
import assert from 'node:assert/strict';
import { ProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { clash, poolLab } from './fixtures/poolLab.js';

test('#142 a fresh pool can take the browser port only for the same ready node', async t => {
  const start = () => poolLab({ nodes: [clash('a|a.example')], checkEgress: false }, [['p', 'a']], { web: {} });
  const previous = await start();
  const port = await previous.pool.endpoint('p'), node = previous.pool.selected('p')!;
  const next = await start();
  t.after(() => next.done());
  try {
    await assert.rejects(next.pool.resumeEndpoint('p', port, node), /in use|EADDRINUSE/);
  } finally { await previous.done(); }
  await assert.rejects(next.pool.resumeEndpoint('p', port, 'gone'), /node/);
  assert.equal(await next.pool.resumeEndpoint('p', port, node), port);
  assert.equal(await next.pool.endpoint('p'), port);
});

test('#142 a bridge is re-created on its exact old port or refused, never silently moved', async () => {
  const first = new ProxyBridgePool(), second = new ProxyBridgePool();
  const plan = { mode: 'fixed', server: { kind: 'proxy', scheme: 'http', host: '127.0.0.1', port: 1, username: 'fixture', password: 'fixture' } } as const;
  try {
    const port = await first.ensurePort('p', plan);
    await assert.rejects(second.ensurePort('p', plan, port), /EADDRINUSE/);
    await first.closeAll();
    assert.equal(await second.ensurePort('p', plan, port), port);
    assert.equal(second.portOf('p'), port);
  } finally { await first.closeAll(); await second.closeAll(); }
});
