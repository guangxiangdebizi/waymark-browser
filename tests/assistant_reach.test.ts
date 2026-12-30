import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { askModel } from '../src/assistant/clients/ask.js';
import { testConnection } from '../src/assistant/clients/models.js';
import { fetchModel } from '../src/assistant/connections.js';
import type { Connection, ModelEvent } from '../src/assistant/types.js';
import { sharedProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { useSystemProxy } from '../src/browser/network/systemProxy.js';
import { startModelServer, type ModelServer } from './fixtures/modelServer.js';

/** The way from Waymark to a provider: what other programs of this computer reach, the assistant reaches too. */

let model: ModelServer, proxy: Server, odd: Server, asked: IncomingMessage[] = [];
const through: string[] = [], port = (server: Server) => (server.address() as AddressInfo).port, listen = (server: Server) => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
before(async () => {
  model = await startModelServer(({ tools }) => tools.length ? { calls: [{ name: 'waymark_ping' }] } : { text: 'ok' });
  proxy = createServer();
  proxy.on('connect', (request, client: Socket) => {
    through.push(request.url!);
    const socket = connect(Number(new URL(model.url).port), '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); socket.pipe(client); client.pipe(socket); });
    for (const end of [socket, client]) end.on('error', () => { socket.destroy(); client.destroy(); }).on('close', () => { socket.destroy(); client.destroy(); });
  });
  odd = createServer((request, response) => { asked.push(request); if (request.url!.startsWith('/moved')) response.writeHead(301, { location: 'https://elsewhere.example/v1/' }).end(); });
  await Promise.all([listen(proxy), listen(odd)]);
});
after(async () => { useSystemProxy(undefined); await sharedProxyBridgePool().closeAll(); await model.close(); for (const server of [proxy, odd]) { server.closeAllConnections(); server.close(); } });
const connection = (baseUrl: string): Connection => ({ api: 'openai-chat', baseUrl, key: 'sk-invented-0123456789abcdef', headers: {}, provider: 'other', name: 'Stand-in' });
const tried = (baseUrl: string) => testConnection(connection(baseUrl), 'stand-in', fetchModel, new AbortController().signal, 2000);

test('a provider that is only reached through the proxy of the system is reached', async () => {
  useSystemProxy(async () => `PROXY 127.0.0.1:${port(proxy)}`);
  const test = await tried('http://models.example/v1');
  assert.ok(test.ok, JSON.stringify(test));
  assert.deepEqual([...new Set(through)], ['models.example:80']);
  const before = through.length;
  assert.ok((await tried(`${model.url}/v1`)).ok);
  assert.equal(through.length, before, 'a model on this computer is asked straight');
});

test('what stands in the way is named', async () => {
  const said = async () => { const test = await tried('http://models.invalid/v1'); assert.ok(!test.ok); return `${test.reason}: ${test.message}`; };
  useSystemProxy(async () => 'DIRECT');
  assert.match(await said(), /^NOT_REACHED: .*its name could not be found/);
  useSystemProxy(async () => 'PROXY 127.0.0.1:9');
  assert.match(await said(), /^NOT_REACHED: .*the proxy could not reach it/);
  useSystemProxy(async () => undefined);
  assert.match(await said(), /^NOT_REACHED: .*set by a script, which only the desktop app can read/);
  const moved = await tried(`http://127.0.0.1:${port(odd)}/moved`);
  assert.ok(!moved.ok && moved.reason === 'WRONG_ADDRESS' && /it sends on to https:\/\/elsewhere\.example/.test(moved.message), JSON.stringify(moved));
});

test('a question that is given up is ended at the provider as well', async () => {
  asked = [];
  let gone = 0;
  const events: ModelEvent[] = [];
  await assert.rejects(async () => { for await (const event of askModel({ connection: connection(`http://127.0.0.1:${port(odd)}/v1`), model: 'm', system: '', tools: [], messages: [{ role: 'person', text: 'Go' }], signal: new AbortController().signal }, fetchModel, { silenceMs: 100, pausesMs: [100], longestMs: 1000 })) { events.push(event); gone ||= asked.filter(one => one.socket.destroyed).length; } }, /no answer for/);
  assert.equal(asked.length, 2);
  for (let i = 0; i < 50 && asked.some(one => !one.socket.destroyed); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(asked.map(one => one.socket.destroyed), [true, true], 'nothing goes on that is paid for and not heard');
});
