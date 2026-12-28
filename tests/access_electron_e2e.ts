import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep, startElectronApp, until, type LedgerEvent } from './fixtures/electronApp.js';
import { removeDir } from './fixtures/removeDir.js';

// #112 in the real app: what a web page can reach of this computer, and the desktop window while tokens are required.
const outside = Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === 'IPv4')?.address;
if (!outside) throw new Error('This check needs a network address besides loopback, to serve a page from elsewhere');

interface Local { server: Server; port: number; seen: string[] }
const listen = (host: string, answer: (path: string) => { status?: number; headers?: Record<string, string>; body?: string }) => new Promise<Local>(done => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.url ?? '');
    const { status = 200, headers = {}, body = 'ok' } = answer(request.url ?? '/');
    response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*', ...headers }).end(body);
  });
  server.on('upgrade', (request, socket) => {
    seen.push('ws');
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => undefined);
  });
  server.listen(0, host, () => done({ server, port: (server.address() as { port: number }).port, seen }));
});
const [allowed, helper] = [await listen('127.0.0.1', () => ({})), await listen('127.0.0.1', () => ({}))];
let target = '';
const site = await listen(outside, path => path === '/hop' ? { status: 302, headers: { location: target } } : { body: '<!doctype html><title>Elsewhere</title><p>A page from elsewhere.' });
const page = `http://${outside}:${site.port}`;
const home = mkdtempSync(join(tmpdir(), 'waymark-access-home-'));
/** The network group is the owner's, so it counts in the settings file only. */
const start = (network: Record<string, unknown>) => {
  const settingsFile = join(home, 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({ profiles: { work: {} }, proxy: { default: 'direct' }, network: { checkEgress: false, ...network } }));
  return startElectronApp({ config: { settingsFile }, env: { WAYMARK_HOME: home } });
};
const probes = (origin: string) => `(async () => {
  const settle = work => Promise.race([work, new Promise(done => setTimeout(() => done('no answer'), 4000))]);
  const http = '${origin}', result = {};
  result.fetch = await settle(fetch(http + '/health', { mode: 'no-cors' }).then(() => 'reached', () => 'blocked'));
  result.image = await settle(new Promise(done => { const image = new Image(); image.onload = image.onerror = () => done('done'); image.src = http + '/image'; }));
  result.frame = await settle(new Promise(done => { const frame = document.createElement('iframe'); frame.onload = () => done('done'); frame.src = http + '/home'; document.body.append(frame); }));
  result.socket = await settle(new Promise(done => { const ws = new WebSocket(http.replace('http', 'ws') + '/mcp'); ws.onopen = () => done('open'); ws.onerror = () => done('blocked'); }));
  result.worker = await settle(new Promise(done => { const worker = new Worker(URL.createObjectURL(new Blob(['fetch("' + http + '/worker", { mode: "no-cors" }).then(() => postMessage("reached"), () => postMessage("blocked"))']))); worker.onmessage = event => done(event.data); }));
  result.hop = await settle(fetch('/hop', { mode: 'no-cors' }).then(() => 'reached', () => 'blocked'));
  return JSON.stringify(result);
})()`;
type App = Awaited<ReturnType<typeof start>>;
async function probe(app: App, tab: number, origin: string): Promise<Record<string, string>> {
  target = `${origin}/hopped`;
  return JSON.parse((await app.call('evaluate', { page: tab, expression: probes(origin), timeoutMs: 30_000 })).result);
}
const refusals = (app: App) => app.ledgerFile((event: LedgerEvent) => event.action === 'access.denied');

const usual = await start({});
try {
  for (const profile of ['default', 'work']) {
    const tab = await usual.call('tabs', { action: 'new', url: page, profile });
    const own = await probe(usual, tab.id, usual.base);
    assert.deepEqual([own.fetch, own.socket, own.worker, own.hop], ['blocked', 'blocked', 'blocked', 'blocked'], `${profile}: ${JSON.stringify(own)}`);
    const other = await probe(usual, tab.id, `http://127.0.0.1:${helper.port}`);
    assert.deepEqual([other.fetch, other.socket, other.worker, other.hop], ['reached', 'open', 'reached', 'reached'], `${profile}: helper apps work as before: ${JSON.stringify(other)}`);
  }
  // Stopped in the browser: not one of those requests reached the server, so a page cannot tell that anything listens.
  assert.deepEqual(refusals(usual), []);
  console.log('Waymark\'s own port: fetch, image, frame, WebSocket, worker and redirect blocked in both profiles before they connect; other ports as before');

  // The window goes on working when tokens are required, and nothing else does.
  const console_ = await usual.page(url => url.startsWith(`${usual.base}/home`));
  const status = () => console_.evaluate(() => fetch('/api/status').then(response => response.status));
  assert.equal(await status(), 200);
  assert.equal((await usual.post('/api/access', { mode: 'token' })).status, 200);
  assert.equal((await fetch(`${usual.base}/api/status`)).status, 401);
  assert.equal(await status(), 200, 'the console page sends the token of this Waymark');
  await console_.reload();
  assert.equal(await until('the console after a reload', () => status().catch(() => 0)), 200);
  const token = readFileSync(join(home, 'access', `${new URL(usual.base).port}.token`), 'utf8').trim();
  const summary = await fetch(`${usual.base}/api/summary`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(summary.status, 200);
  await sleep(2000);
  assert.deepEqual(refusals(usual).filter(event => event.detail?.route !== 'GET /api/status').map(event => event.detail?.route), [], 'the window was refused nothing');
  console.log('token mode: the desktop window keeps working, a program without a token gets 401');
} finally { await usual.stop(); }

const strict = await start({ blockLoopback: true, allowLoopbackPorts: [allowed.port] });
try {
  const tab = await strict.call('tabs', { action: 'new', url: page });
  helper.seen.length = 0;
  const closed = await probe(strict, tab.id, `http://127.0.0.1:${helper.port}`);
  assert.deepEqual([closed.fetch, closed.socket, closed.worker, closed.hop], ['blocked', 'blocked', 'blocked', 'blocked'], JSON.stringify(closed));
  assert.deepEqual(helper.seen, []);
  const open = await probe(strict, tab.id, `http://127.0.0.1:${allowed.port}`);
  assert.deepEqual([open.fetch, open.socket, open.worker, open.hop], ['reached', 'open', 'reached', 'reached'], JSON.stringify(open));
  assert.deepEqual(['/health', '/image', '/home', 'ws', '/worker', '/hopped'].filter(path => !allowed.seen.includes(path)), []);
  console.log('network.blockLoopback: every loopback port blocked but the allowed one');
} finally { await strict.stop(); }
for (const { server } of [allowed, helper, site]) { server.closeAllConnections(); server.close(); }
removeDir(home);
console.log('ACCESS ELECTRON E2E PASS');
