import assert from 'node:assert/strict';
import test from 'node:test';
import { blocksLoopback, isOwnLoopbackPort, loopbackPort, ownLoopbackPort } from '../src/core/auth/loopbackGuard.js';
import { networkSettings } from '../src/core/networkSettings.js';

test('an address of this computer is recognised however it is written', () => {
  for (const [url, port] of [
    ['http://127.0.0.1:9510/health', 9510], ['http://localhost:9510/', 9510], ['http://LOCALHOST.:9510/', 9510], ['http://a.localhost:9510/', 9510], ['ws://127.0.0.1:9510/mcp', 9510],
    ['http://127.1:9510/', 9510], ['http://2130706433:9510/', 9510], ['http://0x7f.0.0.1:9510/', 9510], ['http://127.8.9.10/', 80], ['wss://localhost/', 443], ['http://0.0.0.0:9510/', 9510],
    ['http://[::1]:9510/', 9510], ['http://[::]:9510/', 9510], ['http://[::ffff:127.0.0.1]:9510/', 9510]
  ] as Array<[string, number]>) assert.equal(loopbackPort(url), port, url);
  for (const url of ['https://example.com/', 'http://127.0.0.1.example.com/', 'http://mylocalhost/', 'http://128.0.0.1/', 'data:text/html,x', 'file:///etc/hosts', 'null', '']) assert.equal(loopbackPort(url), undefined, url);
});

test('Waymark\'s own ports are closed to pages and nothing opens them; the rest closes only when asked', () => {
  const own = (port: number) => port === 9510;
  const page = 'https://evil.test', waymark = 'http://127.0.0.1:9510/health', helper = 'http://127.0.0.1:3000/';
  assert.equal(blocksLoopback({ url: waymark, initiator: page }, { own }), true);
  assert.equal(blocksLoopback({ url: waymark, initiator: page }, { own, allowPorts: [9510] }), true, 'a list cannot open them');
  assert.equal(blocksLoopback({ url: waymark, initiator: 'http://127.0.0.1:3000' }, { own }), true, 'nor can a page of another local port');
  assert.equal(blocksLoopback({ url: waymark }, { own }), true, 'a worker names no page');
  assert.equal(blocksLoopback({ url: waymark, initiator: 'http://127.0.0.1:9510' }, { own }), false, 'the console');
  assert.equal(blocksLoopback({ url: waymark, initiator: page, mainFrame: true }, { own }), false, 'the server answers a navigation itself');
  assert.equal(blocksLoopback({ url: helper, initiator: page }, { own }), false, 'helper apps work as before');
  const strict = { own, blockAll: true, allowPorts: [4000] };
  assert.equal(blocksLoopback({ url: helper, initiator: page }, strict), true);
  assert.equal(blocksLoopback({ url: 'ws://localhost:4000/', initiator: page }, strict), false);
  assert.equal(blocksLoopback({ url: helper, initiator: 'http://localhost:8080' }, strict), false, 'a dev server and its API');
  assert.equal(blocksLoopback({ url: 'https://cdn.test/', initiator: page }, strict), false);
});

test('a port is Waymark\'s own as long as something of it listens there', () => {
  const [first, second] = [ownLoopbackPort(41234), ownLoopbackPort(41234)];
  first(); first();
  assert.equal(isOwnLoopbackPort(41234), true);
  second();
  assert.equal(isOwnLoopbackPort(41234), false);
});

test('the network settings are checked', () => {
  assert.deepEqual(networkSettings({ blockLoopback: true, allowLoopbackPorts: [3000, 3000] }).allowLoopbackPorts, [3000]);
  assert.throws(() => networkSettings({ allowLoopbackPorts: ['3000'] }), /allowLoopbackPorts/);
  assert.throws(() => networkSettings({ blockLoopback: 'yes' }), /blockLoopback/);
  assert.equal('blockLoopback' in networkSettings({}), false);
});
