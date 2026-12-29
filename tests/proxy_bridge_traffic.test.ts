import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { PoolIngress } from '../src/browser/network/poolIngress.js';
import { ProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { proxyPlan, type ProfileOptions } from '../src/profiles.js';
import { headers, listen, loopback, toEnd, track, until } from './fixtures/ingress.js';

/** A bridge with the given proxies. `direct` is the system proxy with this computer's own sites around it, so its traffic goes straight. */
async function bridge(t: TestContext, profiles: Record<string, ProfileOptions>, connectTimeoutMs?: number) {
  const pool = new ProxyBridgePool({ connectTimeoutMs }), sockets = new Set<net.Socket>();
  t.after(async () => { for (const socket of sockets) socket.destroy(); await pool.closeAll(); });
  const config = { profiles: { direct: { proxy: 'system', directHosts: ['127.0.0.0/8'] }, ...profiles } };
  const portOf = async (profile: string) => await pool.ensurePort(profile, proxyPlan(config, profile));
  return {
    pool, sockets, portOf,
    /** Like a browser that takes the bridge for its proxy. */
    async ask(profile: string, url: string, options: http.RequestOptions = {}): Promise<{ status?: number; body: string; cut: boolean }> {
      const port = await portOf(profile);
      return await new Promise((resolve, reject) => {
        const request = http.request({ host: loopback, port, path: url, agent: false, maxHeaderSize: 1 << 20, ...options }, response => {
          let body = '';
          response.on('data', chunk => { body += chunk; }).on('end', () => resolve({ status: response.statusCode, body, cut: false })).on('error', () => resolve({ status: response.statusCode, body, cut: true }));
        });
        request.on('error', reject).end();
      });
    },
    async tunnel(profile: string, target: number): Promise<net.Socket> {
      const socket = track(sockets, new net.Socket({ allowHalfOpen: true }).connect(await portOf(profile), loopback));
      socket.write(`CONNECT ${loopback}:${target} HTTP/1.1\r\nHost: ${loopback}:${target}\r\n\r\n`);
      return socket;
    }
  };
}
async function site(t: TestContext, answer: http.RequestListener): Promise<number> {
  const server = http.createServer({ maxHeaderSize: 1 << 20 }, answer);
  t.after(() => { server.close(); server.closeAllConnections(); });
  return await listen(server);
}

test('two accounts behind one gateway have connections of their own', async t => {
  const users = new Map<net.Socket, Set<string>>();
  const gate = await site(t, (req, res) => {
    const user = Buffer.from(String(req.headers['proxy-authorization']).replace(/^Basic /, ''), 'base64').toString();
    users.set(req.socket, (users.get(req.socket) ?? new Set()).add(user));
    res.end('ok');
  });
  const { ask } = await bridge(t, { a: { proxy: `http://alice:x@${loopback}:${gate}` }, b: { proxy: `http://bob:x@${loopback}:${gate}` } });
  for (const account of ['a', 'b', 'a', 'b']) assert.equal((await ask(account, 'http://site.test/')).body, 'ok');
  assert.deepEqual([...users.values()].filter(names => names.size > 1), []);
  assert.deepEqual([...new Set([...users.values()].flatMap(names => [...names]))].sort(), ['alice:x', 'bob:x']);
});

test('a site may think longer than a connection may take to open, before its answer and in the middle of it', async t => {
  const port = await site(t, (req, res) => {
    if (req.url === '/report') { setTimeout(() => res.end('the report'), 1500); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: 1\n\n');
    setTimeout(() => res.end('data: 2\n\n'), 1500);
  });
  const { ask, pool } = await bridge(t, {}, 500);
  assert.deepEqual(await ask('direct', `http://${loopback}:${port}/report`), { status: 200, body: 'the report', cut: false });
  assert.deepEqual(await ask('direct', `http://${loopback}:${port}/events`), { status: 200, body: 'data: 1\n\ndata: 2\n\n', cut: false });
  await until('the places are free again', () => pool.getActiveConnections() === 0);
});

test('a browser that goes ends what was asked for it', async t => {
  let gone = 0;
  const port = await site(t, (_req, res) => { res.write('x'); res.once('close', () => { gone++; }); });
  const { portOf, pool } = await bridge(t, {});
  const request = http.get({ host: loopback, port: await portOf('direct'), path: `http://${loopback}:${port}/endless`, agent: false }, response => { response.once('data', () => request.destroy()); });
  request.on('error', () => undefined);
  await until('the site hears that nobody listens any more', () => gone === 1, 3000);
  await until('its place is free again', () => pool.getActiveConnections() === 0);
});

test('a site that is gone while the browser still has much to send costs no place in the bridge', async t => {
  // As with an upload that a site will not have: an answer, and the connection is closed.
  const refusing = net.createServer(socket => { socket.on('error', () => undefined).end('no', () => socket.destroy()); });
  t.after(() => refusing.close());
  const target = await listen(refusing), { tunnel, pool } = await bridge(t, {});
  for (const bytes of [100, 5_000_000]) {
    const browser = await tunnel('direct', target);
    assert.match(await headers(browser), /^HTTP\/1\.1 200 /);
    assert.equal(String(await toEnd(browser)), 'no');
    browser.end(Buffer.alloc(bytes));
    await sleep(100);
    browser.destroy();
  }
  await until('both places are free again', () => pool.getActiveConnections() === 0, 3000);
});

test('a profile closes at once while its proxy keeps it waiting', async t => {
  const silent = net.createServer(socket => { socket.on('error', () => undefined); });
  t.after(() => silent.close());
  const port = await listen(silent), { tunnel, pool } = await bridge(t, { p: { proxy: `http://u:p@${loopback}:${port}` } });
  const asked = once(silent, 'connection'), client = await tunnel('p', 443);
  await asked;
  const started = performance.now();
  await pool.closeProfile('p');
  assert.ok(performance.now() - started < 1000, 'nobody waits for the answer of a proxy that no longer matters');
  await until('the browser hears of it', () => client.resume().readableEnded || client.destroyed);
});

test('60 KB of cookies and an answer with as long a head pass the bridge as they pass the pool', async t => {
  const port = await site(t, (req, res) => { res.setHeader('x-long', 'z'.repeat(60 * 1024)).end(String(req.headers.cookie?.length)); });
  const { ask } = await bridge(t, {});
  assert.deepEqual(await ask('direct', `http://${loopback}:${port}/`, { headers: { cookie: 'a'.repeat(60 * 1024) } }), { status: 200, body: String(60 * 1024), cut: false });
});

test('a plain upload may take longer than the five minutes Node gives a request, over the bridge and into the pool', async t => {
  const port = await site(t, (req, res) => { let length = 0; req.on('data', chunk => { length += chunk.length; }).on('end', () => res.end(String(length))); });
  // Node's clock for requests, a thousand times faster: five minutes are 0.3 seconds.
  const { createServer } = http, faster = (ms: number) => Math.ceil(ms / 1000);
  t.mock.method(http, 'createServer', ({ requestTimeout = 300_000, headersTimeout = 60_000, ...options }: http.ServerOptions = {}, handler?: http.RequestListener) =>
    createServer({ ...options, requestTimeout: faster(requestTimeout), headersTimeout: faster(headersTimeout), connectionsCheckingInterval: 20 }, handler));
  const { portOf } = await bridge(t, {}), pool = new PoolIngress(async () => ({ port, charge: () => true }));
  t.after(() => pool.close());
  for (const door of [await portOf('direct'), await pool.browser('p')]) {
    const request = http.request({ host: loopback, port: door, method: 'POST', path: `http://${loopback}:${port}/`, agent: false });
    const answered = once(request, 'response') as Promise<[http.IncomingMessage]>;
    for (let part = 0; part < 10; part++) { request.write('x'.repeat(1000)); await sleep(60); }
    request.end();
    const [response] = await answered;
    assert.equal(response.statusCode, 200);
    assert.equal(String(await response.setEncoding('utf8').reduce((all, chunk) => all + chunk, '')), '10000');
  }
});

interface Handle { connect(request: unknown, address: string, port: number): number; setNoDelay(on: boolean): number; setKeepAlive(on: boolean, seconds: number): number }
test('the way to a proxy is as quick and lasts as long as a connection of Chrome\'s own', async t => {
  // What the system is told of each connection, which nothing else shows.
  const { prototype } = (process as unknown as { binding(name: 'tcp_wrap'): { TCP: { prototype: Handle } } }).binding('tcp_wrap').TCP, { connect, setNoDelay, setKeepAlive } = prototype;
  const told = new Map<Handle, { port?: number; noDelay?: boolean; keepAlive?: number }>(), of = (handle: Handle) => { const known = told.get(handle) ?? {}; told.set(handle, known); return known; };
  t.mock.method(prototype, 'connect', function (this: Handle, request: unknown, address: string, port: number) { of(this).port = port; return connect.call(this, request, address, port); });
  t.mock.method(prototype, 'setNoDelay', function (this: Handle, on: boolean) { of(this).noDelay = on; return setNoDelay.call(this, on); });
  t.mock.method(prototype, 'setKeepAlive', function (this: Handle, on: boolean, seconds: number) { if (on) of(this).keepAlive = seconds; return setKeepAlive.call(this, on, seconds); });
  const gate = http.createServer((_req, res) => res.end('ok'));
  gate.on('connect', (_req, socket) => { socket.on('error', () => undefined); socket.write('HTTP/1.1 200 OK\r\n\r\n'); });
  t.after(() => { gate.close(); gate.closeAllConnections(); });
  const port = await listen(gate), { ask, tunnel } = await bridge(t, { p: { proxy: `http://u:p@${loopback}:${port}` } });
  assert.match(await headers(await tunnel('p', 443)), /^HTTP\/1\.1 200 /);
  assert.equal((await ask('p', 'http://site.test/')).body, 'ok');
  assert.deepEqual([...told.values()].filter(item => item.port === port), Array.from({ length: 2 }, () => ({ noDelay: true, keepAlive: 45, port })));
});
