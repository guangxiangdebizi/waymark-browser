import assert from 'node:assert/strict';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { chromeLaunchOptions } from '../src/browser/network/ProfileTransport.js';
import { sharedProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { proxyReason } from '../src/browser/network/proxyReason.js';
import { useSystemProxy } from '../src/browser/network/systemProxy.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { isPrivateAddress } from '../src/core/privateAddress.js';
import type { AppConfig } from '../src/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { replaceProfiles } from '../src/profiles.js';
import { chromeServer } from './fixtures/chromeServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Z9 with a real Chrome: this computer's own name is a host of the own network, and a proxy that cannot reach it resets
// the connection, as one outside of a company does. Nothing leaves this computer.
const root = mkdtempSync(join(tmpdir(), 'wm-direct-'));
after(() => removeDir(root));
const NAME = hostname().toLowerCase(), LAN = await lookup(NAME, { all: true }).then(found => found.find(({ family, address }) => family === 4 && isPrivateAddress(address) && !address.startsWith('127.'))?.address, () => undefined);

const listen = async (t: TestContext, listener: RequestListener, host: string) => {
  const server = createServer(listener).listen(0, host);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, port: (server.address() as AddressInfo).port };
};
async function stage(t: TestContext) {
  const seen: string[] = [];
  const site = await listen(t, (_request, response) => { response.setHeader('content-type', 'text/html'); response.end('<title>inside</title>'); }, '0.0.0.0');
  const proxy = await listen(t, (request, response) => {
    seen.push(new URL(request.url!).host);
    if (request.url!.includes(`:${site.port}/`)) return void request.socket.resetAndDestroy();
    response.setHeader('content-type', 'text/html'); response.end('<title>outside</title>');
  }, '127.0.0.1');
  const open = async (config: AppConfig, address: string) => {
    const context = await chromium.launchPersistentContext(mkdtempSync(join(root, 'p-')), { channel: 'chrome', ...await chromeLaunchOptions(config, 'work', undefined, async () => 0), executablePath: undefined });
    try {
      const page = await context.newPage();
      try { await page.goto(address, { timeout: 20_000 }); return { title: await page.title() }; }
      catch (error) { return { error }; }
    } finally { await context.close(); }
  };
  return { seen, site, proxy, open };
}
const config = (work: Record<string, unknown>, proxy: Record<string, unknown> = {}) => ({ browser: { headless: true }, profiles: { work }, proxy, network: networkSettings({}) }) as unknown as AppConfig;

test('Z9: Chrome goes around a proxy for the hosts on the list, and for no other', { skip: LAN ? false : 'this computer has no name in a private network', timeout: 110_000 }, async t => {
  const { seen, site, proxy, open } = await stage(t), upstream = `http://127.0.0.1:${proxy.port}`;
  const byName = `http://${NAME}:${site.port}/`, byNumber = `http://${LAN}:${site.port}/`;

  const before = config({ proxy: upstream }), failed = await open(before, byNumber);
  assert.match(String(failed.error), /ERR_(CONNECTION_RESET|EMPTY_RESPONSE|CONNECTION_CLOSED)/, 'the case of the report');
  assert.equal((await proxyReason(before, async () => 'work', byNumber, { error: failed.error }))?.directAddress, `${LAN}:${site.port}`);
  assert.deepEqual([...new Set(seen.splice(0))], [`${LAN}:${site.port}`]);

  for (const [entry, address] of [[NAME, byName], [`${LAN!.split('.')[0]}.0.0.0/8`, byNumber], [LAN, byNumber]] as const) {
    assert.deepEqual(await open(config({ proxy: upstream, directHosts: [entry] }), address), { title: 'inside' }, entry);
    assert.deepEqual(seen, [], entry);
  }
  assert.deepEqual(await open(config({ proxy: upstream, directHosts: [NAME] }), 'http://shop.example/'), { title: 'outside' });
  assert.deepEqual([...new Set(seen.splice(0))], ['shop.example']);
});

test('Z9: Chrome with the system proxy and a list goes over the bridge; without one it says who is the reason', { skip: LAN ? false : 'this computer has no name in a private network', timeout: 110_000 }, async t => {
  const { seen, site, proxy, open } = await stage(t), address = `http://${NAME}:${site.port}/`;
  t.after(() => { useSystemProxy(undefined); return sharedProxyBridgePool().closeAll(); });
  useSystemProxy(async () => `PROXY 127.0.0.1:${proxy.port}`);
  const listed = config({ proxy: 'system', directHosts: [NAME] });
  assert.deepEqual(await open(listed, address), { title: 'inside' });
  assert.deepEqual(seen, []);
  assert.deepEqual(await open(listed, 'http://shop.example/'), { title: 'outside' });
  const found = await proxyReason(config({ proxy: 'system' }), async () => 'work', address, { error: new Error('net::ERR_CONNECTION_RESET') });
  assert.equal(found?.directAddress, `${LAN}:${site.port}`);
});

test('a rule that sends "*.name" direct lets Chrome find the name itself', { skip: LAN ? false : 'this computer has no name in a private network', timeout: 60_000 }, async t => {
  const { seen, site, proxy, open } = await stage(t);
  assert.deepEqual(await open(config({}, { default: `http://127.0.0.1:${proxy.port}`, rules: [{ match: [`*.${NAME}`], server: 'direct' }] }), `http://${NAME}:${site.port}/`), { title: 'inside' });
  assert.deepEqual(seen, []);
});

test('Z9: an agent is told the reason, makes the call that it is given, and reads the page', { skip: LAN ? false : 'this computer has no name in a private network', timeout: 110_000 }, async t => {
  const { seen, site, proxy } = await stage(t), waymark = await chromeServer({ '/': '<title>start</title>' });
  t.after(() => waymark.close());
  const upstream = `http://127.0.0.1:${proxy.port}`, address = `http://${LAN}:${site.port}/`;
  replaceProfiles(waymark.config, { work: { proxy: upstream, engine: 'chrome' } });
  const client = new Client({ name: 'codex', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${waymark.base}/mcp`)));
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: args }) as { content: Array<{ text?: string }> }, text = content.map(({ text = '' }) => text).join('');
    assert.match(text, /\{/, text);
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Record<string, any>;
  };
  const refused = await call('navigate', { url: address, profile: 'work', newTab: true });
  assert.match(JSON.stringify(refused), /The proxy is the likely reason/, JSON.stringify(refused));
  assert.match(refused.hint, /The tab opened for this address is closed/, 'what became of the tab is still said');
  const other = await call('tabs', { action: 'new', url: address, profile: 'work' });
  assert.deepEqual([other.ok, other.closed, other.hint, other.example], [false, true, refused.hint, refused.example], 'tabs new says the same');
  assert.deepEqual(refused.example, { tool: 'profiles', action: 'configure', profile: 'work', directHosts: [LAN] });
  seen.splice(0);
  const { tool, ...args } = refused.example;
  await call(tool, args);
  assert.deepEqual(JSON.parse(readFileSync(waymark.config.settingsFile!, 'utf8')).profiles.work.directHosts, [LAN]);
  const opened = await call('navigate', { url: address, profile: 'work', newTab: true });
  assert.equal(opened.title, 'inside', JSON.stringify(opened));
  assert.deepEqual(seen.filter(host => host.startsWith(LAN!)), []);

  // The browser of the default profile lives as long as Waymark, so it is told apart from one that can be parked.
  await call('navigate', { url: `${waymark.site}/`, newTab: true });
  const wrong = await call('network', { action: 'settings', directHosts: ['https://a.example/x'] });
  assert.deepEqual([wrong.code, wrong.reason, wrong.entry], ['USAGE', 'direct-host', 'https://a.example/x']);
  const all = await call('network', { action: 'settings', directHosts: ['*.corp.example'] });
  assert.deepEqual([all.directHosts, all.afterRelaunch.sort()], [['*.corp.example'], ['default', 'work']], 'the browsers that run are named and stay');
  assert.match(all.next, /"profile":"work"\}.*The default profile takes it when Waymark starts again/);
  assert.deepEqual((await call('network', {})).directHosts, ['*.corp.example']);
  assert.deepEqual(JSON.parse(readFileSync(waymark.config.settingsFile!, 'utf8')).proxy.directHosts, ['*.corp.example']);
});
