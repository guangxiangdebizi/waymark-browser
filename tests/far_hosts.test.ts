import assert from 'node:assert/strict';
import dns from 'node:dns';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { createNetworkPool } from '../src/browser/network/runtime.js';
import { openSocks5Tunnel } from '../src/browser/network/socks5Client.js';
import { networkSettings } from '../src/core/networkSettings.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';
import { listen } from './fixtures/ingress.js';
import { clash } from './fixtures/poolLab.js';

interface Wrap { TCP: { prototype: { connect(request: unknown, address: string, port: number): number } } }
/** `far.test` has an IPv4 and an IPv6 address. The first takes `ms` for a handshake, and the second is one this computer cannot reach. */
async function far(t: TestContext, server: net.Server, ms: number): Promise<number> {
  const port = await listen(server), { lookup } = dns;
  t.after(() => server.close());
  t.mock.method(dns, 'lookup', (host: string, options: dns.LookupOptions, done: (...args: unknown[]) => void) => {
    if (host !== 'far.test') return lookup(host, options, done as never);
    process.nextTick(() => { if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]); else done(null, '127.0.0.1', 4); });
  });
  // The handshake itself is the system's, so the system's part is what waits.
  const { prototype } = (process as unknown as { binding(name: 'tcp_wrap'): Wrap }).binding('tcp_wrap').TCP, { connect } = prototype;
  t.mock.method(prototype, 'connect', function (this: unknown, request: unknown, address: string, to: number) {
    if (to !== port) return connect.call(this as never, request, address, to);
    setTimeout(() => { try { connect.call(this as never, request, address, to); } catch { /* let go of meanwhile */ } }, ms);
    return 0;
  });
  return port;
}

test('an account reaches its gateway on the other side of the world, whichever of its addresses answers', async t => {
  const asked: string[] = [];
  const port = await far(t, http.createServer((req, res) => { asked.push(req.url!); res.end('through the gateway'); }), 400);
  const bridge = new ProxyBridgePool();
  t.after(() => bridge.closeAll());
  const door = await bridge.ensurePort('p', { mode: 'fixed', server: { kind: 'proxy', scheme: 'http', host: 'far.test', port, username: 'u', password: 'p' } });
  const answer = await new Promise<string>((resolve, reject) => { http.get({ host: '127.0.0.1', port: door, path: 'http://site.test/', agent: false }, res => { let body = ''; res.on('data', part => { body += part; }).on('end', () => resolve(`${res.statusCode} ${body}`)); }).on('error', reject); });
  assert.deepEqual([answer, asked], ['200 through the gateway', ['http://site.test/']]);
});

test('and so does one whose gateway speaks SOCKS5', async t => {
  const port = await far(t, net.createServer(socket => { socket.on('error', () => undefined).once('data', () => { socket.write(Buffer.from([5, 0])); socket.once('data', () => socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))); }); }), 400);
  (await openSocks5Tunnel({ host: 'far.test', port }, 'site.test', 443)).destroy();
});

test('a subscription there is read', async t => {
  const port = await far(t, http.createServer((_req, res) => res.end(clash('A|a.example'))), 400);
  const root = await mkdtemp(join(tmpdir(), 'wm-far-'));
  t.after(() => removeDir(root));
  const pool = createNetworkPool({ settingsFile: join(root, 'settings.json'), network: networkSettings({}), profiles: {}, storage: { dataDir: root } } as unknown as AppConfig, () => undefined);
  t.after(() => pool.close());
  assert.deepEqual((await pool.readFeed(`http://far.test:${port}/sub`)).nodes.map(({ name }) => name), ['A']);
});

test('a host none of whose addresses answers fails with what the last one said', async () => {
  const closed = net.createServer(), port = await listen(closed);
  await new Promise(resolve => closed.close(resolve));
  await assert.rejects(openSocks5Tunnel({ host: 'localhost', port }, 'site.test', 443), /ECONNREFUSED/);
});
