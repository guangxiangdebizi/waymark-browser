// Z9 in the desktop app: a tab of its own window behind a proxy that cannot reach the own network, the reply that says so,
// and the list that takes the host around the proxy without a restart. Needs `npm run build`.
import assert from 'node:assert/strict';
import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import { isPrivateAddress } from '../src/core/privateAddress.js';
import { startElectronApp } from './fixtures/electronApp.js';

const LAN = (await lookup(hostname(), { all: true })).find(({ family, address }) => family === 4 && isPrivateAddress(address) && !address.startsWith('127.'))?.address;
assert.ok(LAN, 'this computer has no address in a private network');
const seen: string[] = [];
const site = createServer((_request, response) => { response.setHeader('content-type', 'text/html'); response.end('<title>inside</title>'); }).listen(0, '0.0.0.0');
const proxy = createServer((request, response) => {
  const { host, pathname } = new URL(request.url!);
  seen.push(host);
  if (host.startsWith(LAN)) return void (pathname === '/gateway' ? response.writeHead(502).end('no way') : request.socket.resetAndDestroy());
  response.setHeader('content-type', 'text/html'); response.end('<title>outside</title>');
}).listen(0, '127.0.0.1');
await Promise.all([site, proxy].map(server => server.listening || new Promise(done => server.once('listening', done))));
const upstream = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, address = `http://${LAN}:${(site.address() as AddressInfo).port}`;

const app = await startElectronApp({ config: { proxy: { default: upstream }, profiles: { sys: { proxy: 'system', directHosts: [`${LAN.split('.')[0]}.0.0.0/8`] } } } });
try {
  const failed = await app.tryCall('navigate', { url: `${address}/`, newTab: true });
  assert.equal(failed.ok, false);
  assert.match(failed.value.hint, /The proxy is the likely reason/, JSON.stringify(failed.value));
  assert.deepEqual(failed.value.example, { tool: 'network', action: 'settings', directHosts: [LAN] });
  const gateway = await app.tryCall('navigate', { url: `${address}/gateway`, newTab: true });
  assert.equal(gateway.value.httpStatus, 502, JSON.stringify(gateway.value));
  assert.match(gateway.value.hint, /The proxy is the likely reason/);
  assert.ok(seen.splice(0).some(host => host.startsWith(LAN)));

  const { tool, ...args } = failed.value.example;
  const set = await app.tryCall(tool, args);
  assert.deepEqual([set.value.directHosts, set.value.afterRelaunch], [[LAN], undefined], 'the window takes it at once');
  const opened = await app.tryCall('navigate', { url: `${address}/`, newTab: true });
  assert.equal(opened.value.title, 'inside', JSON.stringify(opened.value));
  assert.deepEqual(seen.filter(host => host.startsWith(LAN)), []);
  assert.equal((await app.tryCall('navigate', { url: 'http://shop.example/', newTab: true })).value.title, 'outside', 'every other host still goes to the proxy');

  // The system proxy of this computer stays what it is: only the host on the list is opened.
  const system = await app.tryCall('navigate', { url: `${address}/`, profile: 'sys', newTab: true });
  assert.equal(system.value.title, 'inside', JSON.stringify(system.value));
  console.log('PASS', JSON.stringify({ hint: failed.value.hint }));
} finally {
  await app.stop();
  for (const server of [site, proxy]) { server.closeAllConnections(); server.close(); }
}
