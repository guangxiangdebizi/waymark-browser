import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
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

// Chrome and Node need not agree on a Mac's .local name. Give both the same fixture DNS record.
// The site still uses a real private interface: Chromium implicitly bypasses proxies for loopback.
const NAME = 'office.waymark.test';
const adapter = Object.values(networkInterfaces()).flat().find(n => n?.family === 'IPv4' && !n.internal && isPrivateAddress(n.address));
assert.ok(adapter, 'The direct host tests need a private IPv4 interface other than loopback');
const LAN = adapter.address;
const root = mkdtempSync(join(tmpdir(), 'wm-direct-'));
after(() => removeDir(root));

function resolveFixture(args: string[]) {
  const flag = '--host-resolver-rules=', index = args.findIndex(arg => arg.startsWith(flag));
  const rules = index < 0 ? [] : args[index].slice(flag.length).split(/\s*,\s*/);
  // Chromium applies EXCLUDE to every MAP. Replace just the permitted lookup, never a blocked one.
  const allowed = rules.indexOf(`EXCLUDE ${NAME}`);
  if (index >= 0) {
    assert.notEqual(allowed, -1, 'the direct name must be allowed to resolve');
    rules.splice(allowed, 1);
    args.splice(index, 1);
  }
  args.push(flag + [`MAP ${NAME} ${LAN}`, ...rules].join(', '));
}

const listen = async (t: TestContext, listener: RequestListener, host: string) => {
  const server = createServer(listener).listen(0, host);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, port: (server.address() as AddressInfo).port };
};
async function stage(t: TestContext) {
  const seen: string[] = [];
  const site = await listen(t, (_request, response) => { response.setHeader('content-type', 'text/html'); response.end('<title>inside</title>'); }, LAN);
  const proxy = await listen(t, (request, response) => {
    const { host } = new URL(request.url!);
    // Chrome looks for its own updates when it likes; these tests are about the pages.
    if (host !== 'update.googleapis.com') seen.push(host);
    if (request.url!.includes(`:${site.port}/`)) return void request.socket.resetAndDestroy();
    response.setHeader('content-type', 'text/html'); response.end('<title>outside</title>');
  }, '127.0.0.1');
  const open = async (config: AppConfig, address: string) => {
    const options = await chromeLaunchOptions(config, 'work', undefined, async () => 0);
    if (new URL(address).hostname === NAME) resolveFixture(options.args);
    const context = await chromium.launchPersistentContext(mkdtempSync(join(root, 'p-')), { channel: 'chrome', ...options, executablePath: undefined });
    try {
      const page = await context.newPage();
      try { await page.goto(address, { timeout: 20_000 }); return { title: await page.title() }; }
      catch (error) { return { error }; }
    } finally { await context.close(); }
  };
  return { seen, site, proxy, open };
}
const config = (work: Record<string, unknown>, proxy: Record<string, unknown> = {}) => ({ browser: { headless: true }, profiles: { work }, proxy, network: networkSettings({}) }) as unknown as AppConfig;

test('Z9: Chrome goes around a proxy for the hosts on the list, and for no other', { timeout: 110_000 }, async t => {
  const { seen, site, proxy, open } = await stage(t), upstream = `http://127.0.0.1:${proxy.port}`;
  const byName = `http://${NAME}:${site.port}/`, byNumber = `http://${LAN}:${site.port}/`;

  const before = config({ proxy: upstream }), failed = await open(before, byNumber);
  assert.match(String(failed.error), /ERR_(CONNECTION_RESET|EMPTY_RESPONSE|CONNECTION_CLOSED)/, 'the case of the report');
  assert.equal((await proxyReason(before, async () => 'work', byNumber, { error: failed.error }))?.directAddress, `${LAN}:${site.port}`);
  assert.deepEqual([...new Set(seen.splice(0))], [`${LAN}:${site.port}`]);

  for (const [entry, address] of [[NAME, byName], [`${LAN.split('.')[0]}.0.0.0/8`, byNumber], [LAN, byNumber]] as const) {
    assert.deepEqual(await open(config({ proxy: upstream, directHosts: [entry] }), address), { title: 'inside' }, entry);
    assert.deepEqual(seen, [], entry);
  }
  assert.deepEqual(await open(config({ proxy: upstream, directHosts: [NAME] }), 'http://shop.example/'), { title: 'outside' });
  assert.deepEqual([...new Set(seen.splice(0))], ['shop.example']);
});

test('Z9: Chrome with the system proxy and a list goes over the bridge; without one it says who is the reason', { timeout: 110_000 }, async t => {
  const { seen, site, proxy, open } = await stage(t), address = `http://${NAME}:${site.port}/`;
  t.after(() => { useSystemProxy(undefined); return sharedProxyBridgePool().closeAll(); });
  useSystemProxy(async () => `PROXY 127.0.0.1:${proxy.port}`);
  const listed = config({ proxy: 'system', directHosts: [NAME] });
  assert.deepEqual(await open(listed, address), { title: 'inside' });
  assert.deepEqual(seen, []);
  assert.deepEqual(await open(listed, 'http://shop.example/'), { title: 'outside' });
  assert.deepEqual([...new Set(seen.splice(0))], ['shop.example']);
  const found = await proxyReason(config({ proxy: 'system' }), async () => 'work', address, { error: new Error('net::ERR_CONNECTION_RESET') }, {
    lookup: async host => { assert.equal(host, NAME); return [LAN]; }
  });
  assert.equal(found?.directAddress, `${LAN}:${site.port}`);
});

test('a rule that sends "*.name" direct lets Chrome find the name itself', { timeout: 60_000 }, async t => {
  const { seen, site, proxy, open } = await stage(t);
  assert.deepEqual(await open(config({}, { default: `http://127.0.0.1:${proxy.port}`, rules: [{ match: [`*.${NAME}`], server: 'direct' }] }), `http://${NAME}:${site.port}/`), { title: 'inside' });
  assert.deepEqual(seen, []);
});

test('Z9: an agent is told the reason, makes the call that it is given, and reads the page', { timeout: 110_000 }, async t => {
  const { seen, site, proxy } = await stage(t), waymark = await chromeServer({ '/': '<title>start</title>' });
  t.after(() => waymark.close());
  let siteRequests = 0;
  site.server.on('request', () => { siteRequests++; });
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
  assert.equal(siteRequests, 0, 'a failed proxy must not send an HTTP request directly to the site');
  const trace = { ok: other.ok, code: other.code, closed: other.closed, proxyRequests: seen.length, siteRequests };
  assert.deepEqual([other.ok, other.closed, other.hint, other.example], [false, true, refused.hint, refused.example], 'tabs new says the same: ' + JSON.stringify(trace));
  assert.deepEqual(refused.example, { tool: 'profiles', action: 'configure', profile: 'work', directHosts: [LAN] });
  seen.splice(0);
  const { tool, ...args } = refused.example;
  await call(tool, args);
  assert.deepEqual(JSON.parse(readFileSync(waymark.config.settingsFile!, 'utf8')).profiles.work.directHosts, [LAN]);
  const opened = await call('navigate', { url: address, profile: 'work', newTab: true });
  assert.equal(opened.title, 'inside', JSON.stringify(opened));
  assert.ok(siteRequests > 0, 'after approval the same site received the direct request');
  assert.deepEqual(seen.filter(host => host.startsWith(LAN)), []);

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
