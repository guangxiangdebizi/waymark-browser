import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the site itself saw, to hold the record against. */
export interface SeenRequest { method: string; path: string; body: Buffer; headers: IncomingMessage['headers']; at: number }

export const SECRETS = { password: 'S3cr3t-Passw0rd!', cookie: 'c00kie-value-9f8e7d6c5b4a', bearer: 'bearer-1a2b3c4d5e6f7a8b9c0d', link: 'ml7Qm3Zk9Xv2Bn8Rt5Lp1Ws6Yd4Hf0Gc', csrf: 'csrf-77aa88bb99cc00dd11ee' };

const PAGE = (other: string) => `<!doctype html><title>collector</title><body>
<iframe src="${other}/frame"></iframe>
<form id=f><input id=user><input id=pw type=password><button id=go type=button>Sign in</button></form><p id=out></p>
<script>
const J = { 'content-type': 'application/json' };
fetch('/api/collect?m=xhr-marker', { method: 'POST', headers: { ...J, authorization: 'Bearer ${SECRETS.bearer}' }, body: JSON.stringify({ marker: 'body-marker', ua: navigator.userAgent, screen: screen.width + 'x' + screen.height, nested: JSON.stringify({ password: '${SECRETS.password}', author: 'Jane' }) }) });
fetch('/api/packed', { method: 'POST', body: btoa(JSON.stringify({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, ua: navigator.userAgent })) });
new Response(new Blob([JSON.stringify({ gz: 'gzip-marker', ua: navigator.userAgent, access_token: '${SECRETS.csrf}' })]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer().then(body => fetch('/api/gzip', { method: 'POST', body }));
fetch('/api/opaque', { method: 'POST', body: crypto.getRandomValues(new Uint8Array(6000)) });
fetch('/api/refused').then(r => r.text());
fetch('/data/items.json'); fetch('/data/detail.json?sig=abcdefabcdefabcdef'); fetch('/data/counts.json');
fetch('/login/state.json');
navigator.sendBeacon('/beacon?m=beacon-marker', 'now');
addEventListener('pagehide', () => navigator.sendBeacon('/beacon?m=leave-marker', JSON.stringify({ bye: 'leave-body' })));
document.addEventListener('visibilitychange', () => { if (document.hidden) navigator.sendBeacon('/beacon?m=hidden-marker', 'h'); });
new Worker('/worker.js'); new SharedWorker('/shared.js');
navigator.serviceWorker.register('/sw.js');
const ws = new WebSocket('ws://' + location.host + '/ws?m=ws-marker'); ws.onopen = () => ws.send(JSON.stringify({ frame: 'ws-frame-marker', token: '${SECRETS.bearer}' })); ws.onmessage = () => { window.wsAnswered = 1; };
// A one-time link: the page posts on what came after the #.
if (location.hash) fetch('/api/verify', { method: 'POST', headers: J, body: JSON.stringify({ n: location.hash.slice(1) }) });
go.onclick = () => fetch('/api/enter', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'u=' + encodeURIComponent(user.value) + '&p=' + encodeURIComponent(pw.value) }).then(() => { out.textContent = 'sent'; });
</script>`;

const ITEMS = { items: [{ id: '7412345678901234567', big: 0, title: 'first item' }, { id: '2', big: 0, title: 'second item' }], token: 'content-token' };

export async function collectorSite() {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', part => parts.push(part));
    req.on('end', () => {
      const path = req.url ?? '/', bare = path.split('?')[0], port = (server.address() as AddressInfo).port;
      seen.push({ method: req.method ?? '', path, body: Buffer.concat(parts), headers: req.headers, at: Date.now() });
      const send = (type: string, body: string, status = 200) => { res.writeHead(status, { 'content-type': type, 'access-control-allow-origin': '*' }); res.end(body); };
      if (bare === '/' || bare.startsWith('/open/') || bare.startsWith('/magic/')) { res.setHeader('set-cookie', `sid=${SECRETS.cookie}; HttpOnly; Path=/`); return send('text/html', PAGE(`http://localhost:${port}`)); }
      if (bare === '/quiet') return send('text/html', '<!doctype html><title>quiet</title><p>quiet</p>');
      if (bare === '/frame') return send('text/html', `<script>fetch('/api/frame?m=frame-marker', { method: 'POST', body: 'from-frame' })</script>`);
      if (bare === '/worker.js') return send('text/javascript', `fetch('/api/worker?m=worker-marker')`);
      if (bare === '/shared.js') return send('text/javascript', `fetch('/api/shared?m=shared-marker')`);
      if (bare === '/sw.js') return send('text/javascript', `self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(fetch('/api/sw?m=sw-marker', { method: 'POST', body: 'from-sw' })); })`);
      if (bare === '/api/refused') return send('application/json', JSON.stringify({ error: { type: 'risk', code: 'device_not_trusted' }, session_token: SECRETS.csrf }), 403);
      if (bare === '/data/items.json') return send('application/json', JSON.stringify(ITEMS).replaceAll('"big":0', '"big":7412345678901234567'));
      if (bare === '/data/detail.json') return send('application/json', JSON.stringify({ detail: { likes: 12, tags: ['a', 'b'] }, sid: SECRETS.cookie }));
      if (bare === '/data/counts.json') return send('application/json', '{"views":99}');
      return send('application/json', '{"ok":true}');
    });
  });
  const sockets = new Set<{ destroy(): void }>();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    seen.push({ method: 'WS', path: req.url ?? '', body: Buffer.alloc(0), headers: req.headers, at: Date.now() });
    socket.on('error', () => undefined);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
    socket.write(Buffer.concat([Buffer.from([0x81, 14]), Buffer.from('{"hi":"there"}')]));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, host: '127.0.0.1', seen, close: () => new Promise<void>(done => { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); server.close(() => done()); }) };
}
