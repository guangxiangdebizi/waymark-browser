import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { PoolIngress, type Forward } from '../../src/browser/network/poolIngress.js';

export const loopback = '127.0.0.1';
export const accepted = 'HTTP/1.1 200 Connection Established\r\n\r\n';
export const connectTo = (address = 'fixture.test:443') => 'CONNECT ' + address + ' HTTP/1.1\r\nHost: ' + address + '\r\n\r\n';

export async function listen(server: net.Server): Promise<number> {
  server.listen(0, loopback);
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

export async function until(label: string, check: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await sleep(10);
  }
}

export function track(sockets: Set<net.Socket>, socket: net.Socket) {
  sockets.add(socket);
  const onError = () => socket.destroy();
  socket.on('error', onError).once('close', () => {
    socket.off('error', onError);
    sockets.delete(socket);
  });
  return socket;
}

export function dial(port: number, sockets: Set<net.Socket>, half = false) {
  return track(sockets, new net.Socket({ allowHalfOpen: half }).connect(port, loopback));
}

/** Consume only the requested prefix, leaving any bytes from the same packet for the next reader. */
async function prefix(socket: net.Socket, size?: number): Promise<Buffer> {
  const timer = setTimeout(() => socket.destroy(new Error('Timed out reading stream')), 8000);
  const parts: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      const before = length;
      parts.push(chunk);
      length += chunk.length;
      if (size !== undefined && length < size) continue;
      const all = Buffer.concat(parts);
      const at = size ?? all.indexOf('\r\n\r\n', Math.max(0, before - 3)) + 4;
      if (size === undefined && at === 3) continue;
      if (at < length) socket.unshift(all.subarray(at));
      return all.subarray(0, at);
    }
    throw new Error('Unexpected EOF after ' + length + ' bytes');
  } finally { clearTimeout(timer); }
}
export const headers = async (socket: net.Socket) => (await prefix(socket)).toString('latin1');
export const bytes = (socket: net.Socket, size: number) => prefix(socket, size);

export async function toEnd(socket: net.Socket) {
  const timer = setTimeout(() => socket.destroy(new Error('Timed out waiting for EOF')), 8000);
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) chunks.push(chunk);
    return Buffer.concat(chunks);
  } finally { clearTimeout(timer); }
}

export async function tunnel(port: number, sockets: Set<net.Socket>, address?: string, half = false) {
  const socket = dial(port, sockets, half);
  socket.write(connectTo(address));
  assert.match(await headers(socket), /^HTTP\/1\.1 200 /);
  return socket;
}

export async function fakeCore() {
  const server = http.createServer({ maxHeaderSize: 256 * 1024 });
  const peers = new Set<net.Socket>();
  server.on('connection', socket => track(peers, socket));
  const port = await listen(server);
  const close = async () => {
    const done = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of peers) socket.destroy();
    await done;
  };
  return { server, peers, port, close };
}

export async function lab(t: TestContext, change?: (route: Forward) => Promise<Forward | undefined>, headerBytes?: number, handshakeMs?: number) {
  const core = await fakeCore();
  const clients = new Set<net.Socket>();
  const charged = { upload: 0, download: 0 };
  const route: Forward = { port: core.port, charge: (direction, amount) => { charged[direction] += amount; return true; } };
  const targets: string[] = [];
  const ingress = new PoolIngress(async (_profile, _purpose, target) => {
    targets.push(target);
    return change ? change(route) : route;
  }, undefined, headerBytes, handshakeMs);
  t.after(async () => {
    for (const socket of clients) socket.destroy();
    await ingress.close();
    await core.close();
  });
  const port = await ingress.browser('one');
  return { ...core, corePort: core.port, port, targets, clients, ingress, charged, dial: (half = false) => dial(port, clients, half) };
}
