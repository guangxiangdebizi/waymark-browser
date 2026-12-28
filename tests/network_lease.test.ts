import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { PoolIngress } from '../src/browser/network/poolIngress.js';

export function download(address: string, allowed = true) {
  const url = new URL(address);
  return new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: 'http://fixture.test/data', agent: false,
      headers: { host: 'fixture.test', 'proxy-authorization': allowed ? 'Basic ' + Buffer.from(url.username + ':' + url.password).toString('base64') : 'Basic bad' }
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('#389 leased profile streams without forwarding the credential, and closes on expiry or revoke', async t => {
  const body = 'x'.repeat(200000);
  let count = 0, bytes = 0;
  const core = createServer((req, res) => {
    assert.equal(req.headers['proxy-authorization'], undefined);
    count++;
    res.end(body);
  });
  core.listen(0, '127.0.0.1');
  core.on('connect', (req, socket) => {
    assert.equal(req.headers['proxy-authorization'], undefined);
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    socket.pipe(socket);
  });
  await once(core, 'listening');
  const ingress = new PoolIngress(async (profile, purpose, host) => {
    assert.deepEqual([profile, purpose, host], ['reader', 'download', 'fixture.test']);
    return { port: (core.address() as { port: number }).port, charge: (_, n) => { bytes += n; return true; } };
  });
  t.after(async () => { await ingress.close(); core.close(); });
  const lease = await ingress.lease('reader', 60);
  assert.equal((await download(lease.url, false)).status, 407);
  assert.equal(count, 0);
  assert.equal((await download(lease.url)).body, body);
  assert.equal(bytes, body.length);
  const url = new URL(lease.url);
  const tunnel = connect(+url.port, '127.0.0.1');
  tunnel.write('CONNECT fixture.test:443 HTTP/1.1\r\nHost: fixture.test:443\r\nProxy-Authorization: Basic ' + Buffer.from('wm:' + url.password).toString('base64') + '\r\n\r\n');
  assert.match(String((await once(tunnel, 'data'))[0]), /200/);
  tunnel.write('hello');
  assert.equal(String((await once(tunnel, 'data'))[0]), 'hello');
  assert.equal(bytes, body.length + 10);
  const closed = once(tunnel, 'close');
  assert.equal(await ingress.revoke(lease.lease), true);
  await closed;
  await assert.rejects(download(lease.url));
  const short = await ingress.lease('reader', 0.1);
  await sleep(200);
  await assert.rejects(download(short.url));
});
