import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type net from 'node:net';
import test from 'node:test';
import { accepted, bytes, connectTo, dial, headers, loopback, track, tunnel, until } from './fixtures/ingress.js';
import { clash, poolLab } from './fixtures/poolLab.js';

test('#388: live rule changes and a core restart do not replay or migrate a hundred tunnels', async t => {
  const settings = { nodes: [clash('alpha|one.example')], checkEgress: false };
  const lab = await poolLab(settings, [['p', 'alpha']], { web: {}, adapters: async () => ({ interfaces: ['local'], physical: 'local' }),
    delays: () => 10, times: { retryMs: 30000 } });
  const clients = new Set<net.Socket>(), peers = new Set<net.Socket>();
  const listener = http.createServer();
  let calls = 0;
  listener.on('connection', socket => track(peers, socket));
  listener.on('connect', (_req, socket) => {
    calls++;
    socket.write(accepted);
    socket.pipe(socket);
  });
  t.after(async () => {
    for (const socket of [...clients, ...peers]) socket.destroy();
    if (listener.listening) listener.close();
    await lab.done();
  });
  const port = await lab.pool.endpoint('p');
  /** Where the core listens since its last start. */
  const bind = async () => {
    if (listener.listening) { const closed = once(listener, 'close'); listener.close(); await closed; }
    const inbound = lab.config().listeners!.find(item => item.name === 'wm-p')!;
    listener.listen(inbound.port, loopback);
    await once(listener, 'listening');
  };
  const open = async () => {
    const sockets = await Promise.all(Array.from({ length: 100 }, async (_, id) => {
      const socket = await tunnel(port, clients);
      const value = String(id);
      socket.write(value);
      assert.equal(String(await bytes(socket, value.length)), value);
      socket.resume();
      return socket;
    }));
    assert.equal(peers.size, sockets.length);
    return sockets;
  };
  const blocked = async () => {
    const client = dial(port, clients);
    client.write(connectTo());
    assert.match(await headers(client), /^HTTP\/1.1 503 /);
    client.destroy();
  };
  await bind();
  await open();
  const rules = [{ underlay: 'block', when: { domainSuffix: 'fixture.test' } }];
  await lab.set({ ...settings, rules });
  await until('rule drains all old tunnels', () => !clients.size && !peers.size);
  assert.equal(await lab.pool.endpoint('p'), port);
  await blocked();
  assert.equal(calls, 100);

  await lab.set(settings);
  await bind();
  await open();
  await lab.set({ ...settings, underlay: 'direct' });
  await until('underlay drains all old tunnels', () => !clients.size && !peers.size);
  assert.equal(await lab.pool.endpoint('p'), port);
  assert.equal(calls, 200);
  await bind();
  await open();
  const closed = once(listener, 'close');
  listener.close();
  for (const socket of peers) socket.resetAndDestroy();
  lab.crash();
  await closed;
  await until('crash closes orphaned clients', () => !clients.size && !peers.size);
  await blocked();
  assert.equal(calls, 300);
  assert.equal(await lab.pool.endpoint('p'), port);
  await bind();
  const recovered = await tunnel(port, clients);
  recovered.write('new');
  assert.equal(String(await bytes(recovered, 3)), 'new');
  assert.equal(calls, 301);
  assert.equal(lab.pool.usage.spent('system'), 760);
  assert.equal(lab.pool.usage.spent('direct'), 386);
});
