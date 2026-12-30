import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { startStealthCdpProxy } from '../src/browser/engine/StealthCdpProxy.js';

test('the way to the browser on this computer is not compressed', async t => {
  // Chrome packs every message for a client that offers it. With ten tabs loading, unpacking was half of what Waymark did.
  const browser = createServer(), asked = new Promise<string | undefined>(done => browser.on('upgrade', (req, socket) => { done(req.headers['sec-websocket-extensions'] as string | undefined); socket.destroy(); }));
  await new Promise<void>(done => browser.listen(0, '127.0.0.1', done));
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${(browser.address() as AddressInfo).port}`);
  t.after(async () => { await proxy.close(); browser.closeAllConnections(); browser.close(); });
  const client = new WebSocket(`${proxy.endpoint.replace(/^http/, 'ws')}/devtools/browser/x`);
  client.onerror = () => undefined;
  assert.equal(await asked, undefined);
});

test('an answer never comes before the events that Chrome sent ahead of it', async t => {
  // A page changed its address and the script that did so answered, both in one read: the client still saw the old address.
  const { wsServer: Server } = createRequire(import.meta.url)(join(dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'lib', 'utilsBundle.js'));
  const browser = createServer(), upstream = new Server({ server: browser });
  upstream.on('connection', (socket: any) => socket.on('message', (data: Buffer) => {
    const { id } = JSON.parse(data.toString());
    socket._socket.cork();
    for (const url of ['a', 'b']) socket.send(JSON.stringify({ method: 'Page.navigatedWithinDocument', params: { frameId: 'F', url } }));
    socket.send(JSON.stringify({ id, result: {} }));
    socket._socket.uncork();
  }));
  await new Promise<void>(done => browser.listen(0, '127.0.0.1', done));
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${(browser.address() as AddressInfo).port}`);
  t.after(async () => { await proxy.close(); for (const socket of upstream.clients) socket.terminate(); browser.closeAllConnections(); browser.close(); });
  const client = new WebSocket(`${proxy.endpoint.replace(/^http/, 'ws')}/devtools/browser/x`), got: string[] = [];
  await new Promise(done => { client.onopen = done; });
  const answered = new Promise<void>(done => { client.onmessage = ({ data }) => { const message = JSON.parse(String(data)); got.push(message.params?.url ?? 'answer'); if (got.length === 3) done(); }; });
  client.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' } }));
  await answered;
  assert.deepEqual(got, ['a', 'b', 'answer']);
  client.close();
});

test('the browser tells of a file only after the page has told of the frame it is for', async t => {
  // Playwright looks the frame up when the browser tells it, and forgets a file whose frame it does not know. The page's events may still be in a queue then.
  const { wsServer: Server } = createRequire(import.meta.url)(join(dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'lib', 'utilsBundle.js'));
  const browser = createServer(), upstream = new Server({ server: browser });
  const file = (guid: string, on: 'Browser' | 'Page') => JSON.stringify({ method: `${on}.downloadWillBegin`, params: { guid, frameId: guid }, ...(on === 'Page' ? { sessionId: 'P' } : {}) });
  const done = (guid: string) => JSON.stringify({ method: 'Browser.downloadProgress', params: { guid, state: 'completed' } });
  upstream.on('connection', (socket: any) => socket.on('message', () => {
    for (const raw of [file('early', 'Browser'), done('early'), JSON.stringify({ method: 'Page.frameAttached', params: { frameId: 'early' }, sessionId: 'P' }), file('early', 'Page'), file('late', 'Page'), file('late', 'Browser'), done('late'), file('gone', 'Browser')]) socket.send(raw);
  }));
  await new Promise<void>(ready => browser.listen(0, '127.0.0.1', ready));
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${(browser.address() as AddressInfo).port}`);
  t.after(async () => { await proxy.close(); for (const socket of upstream.clients) socket.terminate(); browser.closeAllConnections(); browser.close(); });
  const client = new WebSocket(`${proxy.endpoint.replace(/^http/, 'ws')}/devtools/browser/x`), got: string[] = [];
  await new Promise(ready => { client.onopen = ready; });
  const all = new Promise<void>(ready => { client.onmessage = ({ data }) => { const { method, params } = JSON.parse(String(data)); got.push(`${method} ${params.guid ?? params.frameId}`); if (got.length === 8) ready(); }; });
  client.send('{"id":1,"method":"Browser.getVersion"}');
  await all;
  assert.deepEqual(got, ['Page.frameAttached early', 'Page.downloadWillBegin early', 'Browser.downloadWillBegin early', 'Browser.downloadProgress early',
    'Page.downloadWillBegin late', 'Browser.downloadWillBegin late', 'Browser.downloadProgress late', 'Browser.downloadWillBegin gone']);
  client.close();
});

test('a page gets nothing of the browser behind the proxy: not by an origin, a tag, or a name that points at this computer', async t => {
  // Chrome refuses an Origin and a Host that is a name. The proxy asks it with a clean request of its own, so it has to refuse them itself.
  const asked: string[] = [], browser = createServer((req, res) => { asked.push(req.url!); res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/browser/key` })); });
  browser.on('upgrade', (req, socket) => { asked.push(`upgrade ${req.url}`); socket.destroy(); });
  await new Promise<void>(done => browser.listen(0, '127.0.0.1', done));
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${(browser.address() as AddressInfo).port}`), own = `127.0.0.1:${proxy.port}`;
  t.after(async () => { await proxy.close(); browser.closeAllConnections(); browser.close(); });
  const ask = (path: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port: proxy.port, path, headers, agent: false }, res => { res.resume(); resolve(res.statusCode!); });
    sent.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); }).on('error', reject).end();
  });
  const socket = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
  for (const headers of [{ host: `evil.test:${proxy.port}` }, { host: own, origin: 'https://evil.test' }, { host: own, origin: 'null' }, { host: own, origin: 'http://127.0.0.1:1' }, { host: `evil.test:${proxy.port}`, origin: `http://evil.test:${proxy.port}` }, { host: own, 'sec-fetch-site': 'cross-site' }, { host: own, 'sec-fetch-site': 'same-site' }]) {
    assert.equal(await ask('/json/version', headers), 403, JSON.stringify(headers));
    assert.equal(await ask('/devtools/browser/key', { ...headers, ...socket }), 403, `socket ${JSON.stringify(headers)}`);
  }
  assert.deepEqual(asked, [], 'the browser never heard of it');
  assert.equal(await ask('/json/version', { host: own }), 200);
  assert.equal(await ask('/json/version', { host: `localhost:${proxy.port}` }), 200, 'a program may use the name');
  // A program on another computer comes through a tunnel or a forwarded port, and names the end it sees.
  for (const host of ['127.0.0.1:9333', 'localhost:9333', '192.168.1.20:9333', '[::1]:9333']) assert.equal(await ask('/json/version', { host }), 200, `tunnel ${host}`);
  for (const host of ['127.0.0.1.evil.test:9333', 'localhost.evil.test', 'evil.test']) assert.equal(await ask('/json/version', { host }), 403, host);
  assert.equal(await ask('/devtools/browser/key', { host: own, ...socket }), 101);
  // Python's websocket-client names the address it connects to as its origin. No page comes from there.
  for (const host of [own, `localhost:${proxy.port}`]) assert.equal(await ask('/devtools/browser/key', { host, origin: `http://${host}`, ...socket }), 101, `origin ${host}`);
});

test('a look at a page is no press in it, and whoever means a press says so', async t => {
  // #509: Playwright sends `userGesture` with every function it calls, and the page could see that somebody had pressed something.
  const { wsServer: Server } = createRequire(import.meta.url)(join(dirname(createRequire(import.meta.url).resolve('playwright-core/package.json')), 'lib', 'utilsBundle.js'));
  const browser = createServer(), upstream = new Server({ server: browser }), arrived: any[] = [];
  upstream.on('connection', (socket: any) => socket.on('message', (data: Buffer) => { const message = JSON.parse(data.toString()); arrived.push(message); socket.send(JSON.stringify({ id: message.id, result: {} })); }));
  await new Promise<void>(done => browser.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${(browser.address() as AddressInfo).port}`, proxies = [await startStealthCdpProxy(endpoint), await startStealthCdpProxy(endpoint, { transparent: true })];
  t.after(async () => { for (const proxy of proxies) await proxy.close(); for (const socket of upstream.clients) socket.terminate(); browser.closeAllConnections(); browser.close(); });
  const through = async (proxy: typeof proxies[0], method: string, params: object) => {
    const client = new WebSocket(`${proxy.endpoint.replace(/^http/, 'ws')}/devtools/browser/x`);
    await new Promise(done => { client.onopen = done; });
    const answered = new Promise(done => { client.onmessage = done; });
    client.send(JSON.stringify({ id: 1, method, params }));
    await answered;
    client.close();
    return arrived.pop();
  };
  const call = { functionDeclaration: '() => 1', objectId: 'o', arguments: [{ value: '"userGesture":true' }], awaitPromise: true };
  assert.deepEqual(await through(proxies[0], 'Runtime.callFunctionOn', { ...call, userGesture: true }), { id: 1, method: 'Runtime.callFunctionOn', params: call });
  assert.deepEqual((await through(proxies[0], 'Runtime.evaluate', { expression: '0', userGesture: true })).params, { expression: '0', userGesture: true });
  assert.equal((await through(proxies[1], 'Runtime.callFunctionOn', { ...call, userGesture: true })).params.userGesture, true, 'where every command goes on as it came');
});
