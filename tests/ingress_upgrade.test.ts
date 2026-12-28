import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { accepted, lab, toEnd, tunnel, until } from './fixtures/ingress.js';

for (const kind of ['connect', 'http', 'ws']) test('#389: WebSocket echo over ' + kind, { timeout: 12000 }, async t => {
  const rig = await lab(t);
  rig.server.on('request', (_req, res) => res.writeHead(426).end());
  const target = 'fixture.test:34567';
  const ws = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const app = http.createServer();
  t.after(() => { for (const client of ws.clients) client.terminate(); ws.close(); });
  const upgrade = (kind === 'connect' ? app : rig.server);
  upgrade.on('upgrade', (req, socket, head) => {
    assert.equal(req.headers.host, target);
    assert.equal(req.headers['proxy-authorization'], undefined);
    assert.match(req.url!, kind === 'connect' ? /^\/chat$/ : /^http:\/\/fixture\.test:34567\/chat$/);
    ws.handleUpgrade(req, socket, head, client => {
      client.send('ready');
      client.on('message', data => client.send(data));
    });
  });
  rig.server.on('connect', (_req, socket) => {
    socket.write(accepted);
    app.emit('connection', socket);
  });
  const pipe = kind === 'connect' ? await tunnel(rig.port, rig.clients, target) : rig.dial();
  const client = new WebSocket('ws://' + target + '/chat', {
    createConnection: () => pipe, perMessageDeflate: false, handshakeTimeout: 5000,
    finishRequest: req => {
      if (kind !== 'connect') req.path = kind + '://' + target + '/chat';
      req.end();
    }
  });
  t.after(() => client.terminate());
  const initial = once(client, 'message');
  assert.equal(String((await initial)[0]), 'ready');
  const echo = once(client, 'message');
  client.send('data');
  assert.equal(String((await echo)[0]), 'data');
  const closing = once(client, 'close');
  client.close(1000);
  assert.equal((await closing)[0], 1000);
  await until('upgrade released', () => !rig.peers.size && !rig.clients.size);
  assert.deepEqual(rig.targets, ['fixture.test']);
  if (kind === 'connect') {
    // CONNECT also meters the inner HTTP handshake.
    assert.equal(rig.charged.upload, pipe.bytesWritten - Buffer.byteLength('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n\r\n'));
    assert.equal(rig.charged.download, pipe.bytesRead - Buffer.byteLength(accepted));
  } else {
    // One masked data frame and close; two unmasked messages and close.
    assert.deepEqual(rig.charged, { upload: 6 + 4 + 8, download: 2 + 5 + 2 + 4 + 4 });
  }
});

test('#389: a declined upgrade relays the final HTTP response and charges only its body', async t => {
  const rig = await lab(t);
  rig.server.on('request', (_req, res) => res.writeHead(426).end());
  rig.server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 3\r\nConnection: close\r\n\r\nno!');
  });
  const client = rig.dial();
  client.write('GET http://fixture.test:34567/chat HTTP/1.1\r\nHost: fixture.test:34567\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  const reply = String(await toEnd(client));
  assert.match(reply, /^HTTP\/1.1 403/);
  assert.ok(reply.endsWith('\r\n\r\nno!'));
  assert.deepEqual(rig.charged, { upload: 0, download: 3 });
});
