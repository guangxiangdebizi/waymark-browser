import assert from 'node:assert/strict';
import { once } from 'node:events';
import { networkSettings } from '../src/core/networkSettings.js';
import http from 'node:http';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectTo, headers, lab, loopback, toEnd } from './fixtures/ingress.js';

const absolute = 'http://[2001:db8::2]:45679/one%20two?q=a%2Bb';
const send = (port: number, options: http.RequestOptions, body?: string) => new Promise<http.IncomingMessage>((resolve, reject) => {
  const req = http.request({ host: loopback, port, path: absolute, agent: false, maxHeaderSize: 256 * 1024, ...options }, resolve);
  req.once('error', reject);
  req.end(body);
});

for (const [method, status] of [['HEAD', 200], ['GET', 204], ['GET', 304]] as const) {
  test('#389: ' + method + ' ' + status + ' has no payload; preserve absolute URL and port', async t => {
    const rig = await lab(t);
    rig.server.on('request', (req, res) => {
      assert.equal(req.url, absolute);
      assert.equal(req.headers.host, '[2001:db8::2]:45679');
      if (status !== 204) res.setHeader('Content-Length', 123);
      res.writeHead(status).end();
    });
    const reply = await send(rig.port, { method });
    assert.equal(reply.statusCode, status);
    if (status !== 204) assert.equal(reply.headers['content-length'], '123');
    for await (const chunk of reply) assert.fail('unexpected body: ' + chunk.length);
    assert.deepEqual(rig.charged, { upload: 0, download: 0 });
  });
}

for (const side of ['client', 'core', 'connect']) test('#389: 60 KiB header from ' + side, async t => {
  const rig = await lab(t);
  const field = 'x'.repeat(60 * 1024);
  if (side === 'connect') {
    rig.server.on('connect', (req, peer) => {
      assert.equal(req.headers['x-test'], field);
      peer.end('HTTP/1.1 200 OK\r\nX-Reply: ' + field + '\r\n\r\n');
    });
    const client = rig.dial();
    client.write(connectTo().replace('\r\n\r\n', '\r\nX-Test: ' + field + '\r\n\r\n'));
    assert.match(await headers(client), /^HTTP\/1.1 200 /);
  } else {
    rig.server.on('request', (req, res) => {
      if (side === 'client') assert.equal(req.headers['x-test'], field);
      if (side === 'core') res.setHeader('X-Reply', field);
      res.end('body');
    });
    const reply = await send(rig.port, { headers: side === 'client' ? { 'X-Test': field } : {} });
    assert.equal(reply.statusCode, 200);
    if (side === 'core') assert.equal(reply.headers['x-reply'], field);
    let body = '';
    for await (const part of reply) body += part;
    assert.equal(body, 'body');
    assert.deepEqual(rig.charged, { upload: 0, download: 4 });
  }
});

test('#389: the operator can change the ingress parser size', async t => {
  const settings = networkSettings({ ingressHeaderBytes: 100000 });
  assert.throws(() => networkSettings({ ingressHeaderBytes: -1 }), /ingressHeaderBytes/);
  const rig = await lab(t, undefined, settings.ingressHeaderBytes);
  rig.server.on('request', (req, res) => res.end(String(req.headers['x-test']?.length)));
  const reply = await send(rig.port, { headers: { 'X-Test': 'x'.repeat(80000) } });
  let result = '';
  for await (const chunk of reply) result += chunk;
  assert.equal(result, '80000');
});

test('#389: chunked upload and download relay their trailers but charge body bytes only', async t => {
  const rig = await lab(t);
  let record = {};
  rig.server.on('request', async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    record = { trailer: req.headers.trailer, value: req.trailers['x-end'], body };
    res.writeHead(200, { 'Transfer-Encoding': 'chunked', Trailer: 'X-Done' });
    res.write('green');
    res.addTrailers({ 'X-Done': 'yes' });
    res.end('blue');
  });
  const req = http.request({ host: loopback, port: rig.port, method: 'POST', path: absolute,
    headers: { 'Transfer-Encoding': 'chunked', Trailer: 'X-End' }, agent: false });
  const waiting = once(req, 'response');
  req.write('one');
  req.addTrailers({ 'X-End': 'up' });
  req.end('two');
  const [reply] = await waiting;
  let body = '';
  for await (const part of reply) body += part;
  assert.equal(body, 'greenblue');
  assert.deepEqual(rig.charged, { upload: 6, download: 9 });
  assert.deepEqual([record, reply.headers.trailer, reply.trailers['x-done']],
    [{ trailer: 'X-End', value: 'up', body: 'onetwo' }, 'X-Done', 'yes']);
});

for (const allow of [true, false]) test('#389: only the core may grant 100-continue (' + allow + ')', async t => {
  const rig = await lab(t);
  let granted = false;
  rig.server.on('checkContinue', async (req, res) => {
    await sleep(35);
    if (!allow) { res.writeHead(417).end(); return; }
    granted = true;
    res.writeContinue();
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(body);
  });
  const client = rig.dial();
  client.write('POST http://fixture.test:20001/submit HTTP/1.1\r\nHost: fixture.test:20001\r\nExpect: 100-continue\r\nContent-Length: 4\r\n\r\n');
  const first = await headers(client);
  if (!allow) {
    assert.match(first, /^HTTP\/1.1 417/);
    assert.equal(rig.charged.upload, 0);
    return;
  }
  assert.match(first, /^HTTP\/1.1 100/);
  assert.ok(granted, 'must not invite the body before the core accepts');
  client.write('test');
  assert.match(await headers(client), /^HTTP\/1.1 200/);
  assert.equal(String(await toEnd(client)), 'test');
  assert.deepEqual(rig.charged, { upload: 4, download: 4 });
});
