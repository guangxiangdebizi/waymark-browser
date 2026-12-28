import assert from 'node:assert/strict';
import { once } from 'node:events';
import type net from 'node:net';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { accepted, bytes, connectTo, headers, lab, toEnd, until } from './fixtures/ingress.js';

test('#389: early data in both handshake packets is forwarded once and charged without the headers', async t => {
  const rig = await lab(t);
  const client = rig.dial();
  const first = Buffer.from([0, 1, 0xff, 3]), answer = Buffer.from([0xff, 0, 7]);
  const received = once(rig.server, 'connect');
  client.write(Buffer.concat([Buffer.from(connectTo('[2001:db8::1]:23456')), first]));
  const [request, peer, head] = await received;
  assert.equal(request.url, '[2001:db8::1]:23456');
  assert.equal(head.length, 0);
  peer.write(Buffer.concat([Buffer.from(accepted), answer]));
  assert.match(await headers(client), /200/);
  assert.deepEqual(await bytes(client, answer.length), answer);
  assert.deepEqual(await bytes(peer, first.length), first);
  assert.deepEqual(rig.targets, ['2001:db8::1']);
  assert.deepEqual(rig.charged, { upload: first.length, download: answer.length });
});

for (const first of ['client', 'core']) test('#389: ' + first + ' sends FIN first and can still read the last reply', async t => {
  const rig = await lab(t);
  const client = rig.dial(true);
  const received = once(rig.server, 'connect');
  client.write(connectTo());
  const [, peer] = await received as [unknown, net.Socket];
  peer.allowHalfOpen = true;
  peer.write(accepted);
  assert.match(await headers(client), /200/);
  const [a, b] = first === 'client' ? [client, peer] : [peer, client];
  a.end('first');
  assert.equal(String(await toEnd(b)), 'first');
  await sleep(35);
  b.end('final');
  assert.equal(String(await toEnd(a)), 'final');
  await until('both ends released', () => !rig.clients.size && !rig.peers.size);
  assert.deepEqual(rig.charged, { upload: 5, download: 5 });
});

for (const reset of ['client', 'core']) test('#389: ' + reset + ' resets midstream; both sockets are discarded', async t => {
  const rig = await lab(t);
  const client = rig.dial();
  const received = once(rig.server, 'connect');
  client.write(connectTo());
  const [, peer] = await received;
  peer.write(accepted);
  assert.match(await headers(client), /200/);
  client.write('one');
  assert.equal(String(await bytes(peer, 3)), 'one');
  peer.write('two');
  assert.equal(String(await bytes(client, 3)), 'two');
  client.resume();
  // The HTTP server hands CONNECT off with allowHalfOpen=true. Close our half when EOF reaches it.
  peer.on('end', () => peer.end());
  peer.resume();
  (reset === 'client' ? client : peer).resetAndDestroy();
  await until('reset drained', () => !rig.peers.size && !rig.clients.size);
  assert.deepEqual(rig.charged, { upload: 3, download: 3 });
});

for (const how of ['reset', 'close']) test('#389: a client disconnects (' + how + ') before the core answers', async t => {
  const rig = await lab(t);
  const received = once(rig.server, 'connect');
  const client = rig.dial();
  client.write(connectTo());
  const [, peer] = await received;
  peer.on('end', () => peer.end()).resume();
  if (how === 'reset') client.resetAndDestroy(); else client.destroy();
  await sleep(30);
  if (!peer.destroyed) peer.end(accepted);
  await until('cancelled upstream released', () => !rig.peers.size && !rig.clients.size);
  assert.deepEqual(rig.charged, { upload: 0, download: 0 });
});

test('#389: response wait ends at CONNECT, not on the next application byte', async t => {
  const rig = await lab(t, undefined, undefined, 350);
  const received = once(rig.server, 'connect');
  const client = rig.dial();
  client.write(connectTo());
  const [, peer] = await received;
  peer.write(accepted);
  assert.match(await headers(client), /200/);
  await sleep(600);
  peer.write('awake');
  assert.equal(String(await bytes(client, 5)), 'awake');
});

test('#388: no late dial when the route is reset during selection', async t => {
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  const rig = await lab(t, async route => { await pending; return route; });
  let attempts = 0;
  rig.server.on('connection', () => attempts++);
  const client = rig.dial();
  client.write(connectTo());
  client.resume();
  await until('selection started', () => rig.targets.length > 0);
  rig.ingress.reset('one');
  resume();
  await until('client closed', () => !rig.clients.size);
  await sleep(30);
  assert.equal(attempts, 0);
});

test('#389: a slow core can send fragments without holding them until EOF', async t => {
  const rig = await lab(t);
  const received = once(rig.server, 'connect');
  const client = rig.dial();
  client.write(connectTo());
  const [, peer] = await received;
  peer.write(accepted);
  assert.match(await headers(client), /200/);
  for (let i = 0; i < 20; i++) {
    await sleep(50);
    const part = Buffer.alloc(50, i);
    peer.write(part);
    assert.deepEqual(await bytes(client, part.length), part);
    assert.equal(rig.charged.download, (i + 1) * part.length);
  }
  client.end();
  peer.end();
});

test('#389: abandoned CONNECT and a silent core cannot hold the slot indefinitely', async t => {
  const rig = await lab(t, undefined, undefined, 250);
  const received = once(rig.server, 'connect');
  const client = rig.dial();
  client.write(connectTo());
  const [, peer] = await received;
  peer.on('end', () => peer.end()).resume();
  client.destroy();
  await until('abandoned CONNECT released', () => !rig.peers.size && !rig.clients.size, 1500);
  assert.deepEqual(rig.charged, { upload: 0, download: 0 });
});
