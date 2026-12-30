import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { sharedProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { systemFetch } from '../src/browser/network/systemFetch.js';
import { useSystemProxy } from '../src/browser/network/systemProxy.js';

/** A provider "on the internet" that only a proxy knows, and the proxy. */
let site: Server, proxy: Server, seen: { method?: string; url?: string; body: string; gone?: boolean }[], through: string[];
const port = (server: Server) => (server.address() as AddressInfo).port;
const listen = (server: Server) => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
before(async () => {
  seen = []; through = [];
  site = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const one = { method: request.method, url: request.url, body, gone: false };
    seen.push(one);
    response.once('close', () => { one.gone = !response.writableFinished; });
    if (request.url === '/moved') { response.writeHead(302, { location: 'https://elsewhere.example/' }).end(); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-two': ['a', 'b'] });
    response.write('data: one\n\n');
    if (request.url === '/open') return;
    setTimeout(() => response.end('data: two\n\n'), 50);
  });
  await listen(site);
  proxy = createServer();
  proxy.on('connect', (request, client: Socket) => {
    through.push(request.url!);
    const socket = connect(port(site), '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); socket.pipe(client); client.pipe(socket); });
    for (const end of [socket, client]) end.on('error', () => { socket.destroy(); client.destroy(); }).on('close', () => { socket.destroy(); client.destroy(); });
  });
  await listen(proxy);
  useSystemProxy(async () => `PROXY 127.0.0.1:${port(proxy)}`);
});
after(async () => { useSystemProxy(undefined); await sharedProxyBridgePool().closeAll(); for (const server of [site, proxy]) { server.closeAllConnections(); server.close(); } });

test('a request with a body goes through the system proxy, and its answer comes in pieces', async () => {
  const response = await systemFetch('http://models.example/v1/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"价":1}' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-two'), 'a, b');
  const reader = response.body!.getReader(), first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), 'data: one\n\n');
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: two\n\n');
  assert.ok((await reader.read()).done);
  assert.deepEqual(through, ['models.example:80']);
  assert.deepEqual([seen[0].method, seen[0].body], ['POST', '{"价":1}']);
});

test('an address on this computer is asked straight, a redirect is only reported', async () => {
  const before = through.length;
  assert.equal(await (await systemFetch(`http://127.0.0.1:${port(site)}/near`)).text(), 'data: one\n\ndata: two\n\n');
  assert.equal(through.length, before);
  const moved = await systemFetch(`http://127.0.0.1:${port(site)}/moved`);
  assert.deepEqual([moved.status, moved.headers.get('location')], [302, 'https://elsewhere.example/']);
});

test('a stop closes the line, before and in the middle of the answer', async () => {
  const stop = new AbortController();
  const response = await systemFetch('http://models.example/open', { signal: stop.signal });
  const reader = response.body!.getReader();
  await reader.read();
  stop.abort();
  await assert.rejects(reader.read());
  for (let i = 0; i < 100 && !seen.at(-1)!.gone; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(seen.at(-1)!.gone);
  await assert.rejects(systemFetch('http://models.example/open', { signal: AbortSignal.abort() }));
});

test('a proxy that cannot reach the address, or a system proxy that cannot be read, is an error and no direct request', async () => {
  const before = seen.length;
  useSystemProxy(async () => 'PROXY 127.0.0.1:9');
  await assert.rejects(systemFetch('http://models.example/x'), /CONNECT with 50/);
  useSystemProxy(async () => { throw new Error('unreadable'); });
  await assert.rejects(systemFetch('http://models.example/x'), /system proxy cannot be read/);
  assert.equal(seen.length, before);
});

test('without a proxy an error is that of the address, and not of a proxy nobody has', async () => {
  useSystemProxy(async () => 'DIRECT');
  await assert.rejects(systemFetch('http://no-such-host.invalid/x'), /ENOTFOUND|EAI_AGAIN/);
  assert.deepEqual(through.filter(address => address.startsWith('no-such-host')), []);
});
