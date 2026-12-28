import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
