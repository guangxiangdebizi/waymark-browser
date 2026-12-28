import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium as playwright } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { buildNonChromiumPrefs } from '../src/browser/engine/NonChromiumEngines.js';
import { dnsEchoUrl, parseDnsEcho } from '../src/browser/network/dnsEgress.js';
import type { LaunchCore } from '../src/browser/network/mihomo.js';
import { NetworkPool, type NodeChange } from '../src/browser/network/Pool.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import { chromeLaunchOptions } from '../src/browser/network/ProfileTransport.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { networkSettings } from '../src/core/networkSettings.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = () => mkdtempSync(join(tmpdir(), 'wm-60-'));
const chromium = findEngineExecutable('chromium', 'auto');
const feed = `proxies:
  - { name: US A, region: US, type: http, server: a.example, port: 8080 }
  - { name: JP A, region: JP, type: http, server: b.example, port: 8080 }
`;
const port = (server: Server) => (server.address() as AddressInfo).port;
const listen = async (server: Server, at = 0) => { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(at, '127.0.0.1', resolve); }); return server; };

/** A site behind an HTTP proxy: names are only known to the proxy. Echoes the languages a request asked for. */
const sites = () => createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<title>${req.headers['accept-language'] ?? ''}</title><link rel="dns-prefetch" href="//prefetched.example"><input id="name">`);
}).on('connect', (_req, socket) => { socket.on('error', () => undefined); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); }); // a closing browser resets its tunnels

/** A managed core that runs no process: its listeners are the proxy above, its node choice is what the pool asked for. */
function fakeCore() {
  const servers = new Map<number, Server>();
  const launch: LaunchCore = async options => {
    const { listeners } = JSON.parse(readFileSync(options.file, 'utf8')) as { listeners: Array<{ port: number }> };
    for (const item of listeners) if (!servers.has(item.port)) servers.set(item.port, await listen(sites(), item.port));
    return { stop: async () => {}, request: async path => path.includes('/delay?') ? Response.json({ delay: 5 }) : new Response(null, { status: 204 }) };
  };
  return { launch, close: () => { for (const server of servers.values()) { server.closeAllConnections(); server.close(); } } };
}

test('#60: the pool tells which profile now leaves through another node, and names the region, not the node id', async () => {
  const root = temp(), core = fakeCore(), changes: NodeChange[] = [];
  let crash: (() => void) | undefined, starts = 0;
  const pool = new NetworkPool(root, networkSettings({ subscriptions: ['https://feed.example/x'] }), new Map([['p', 'auto']]), {
    launch: async options => { crash = options.crashed; starts++; return await core.launch(options); }, fetch: async () => new Response(feed), retryMs: 5
  });
  pool.onChange(() => { throw new Error('a listener that fails'); });
  pool.onChange(change => changes.push(change));
  try {
    await pool.endpoint('p');
    const first = pool.selected('p');
    assert.deepEqual([pool.region('p'), changes.length], ['US', 0], 'the first node is no change');
    crash?.();
    while (starts < 2 || !pool.selected('p')) await sleep(5);
    assert.equal(changes.length, 0, 'the same node after a restart of the core is no change');
    assert.equal(await pool.rotate('p'), true);
    assert.equal(pool.region('p'), 'JP');
    assert.deepEqual(changes, [{ profile: 'p', from: first, to: pool.selected('p'), region: 'JP' }]);
  } finally { await pool.close(); core.close(); removeDir(root); }
});

test('#60: proxied Chromium profiles carry both WebRTC switches and look no name up here; direct ones are left alone', async () => {
  const flags = async (own: unknown, proxy?: unknown) => {
    const config = { browser: { headless: true }, profiles: { p: own ? { proxy: own } : {} }, ...(proxy ? { proxy } : {}), network: networkSettings(undefined) } as unknown as AppConfig;
    const { args } = await chromeLaunchOptions(config, 'p', undefined, async () => 4000, async () => 4001);
    const rules = args.find(arg => arg.startsWith('--host-resolver-rules='))?.slice('--host-resolver-rules='.length);
    return { webrtc: args.filter(arg => arg.includes('webrtc-ip-handling-policy')), rules: rules?.split(' , ') };
  };
  const both = ['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];
  const local = ['EXCLUDE localhost', 'EXCLUDE *.localhost', 'EXCLUDE 127.*', 'EXCLUDE ::1'];
  assert.deepEqual(await flags('http://proxy.example:8080'), { webrtc: both, rules: ['MAP * ~NOTFOUND', ...local, 'EXCLUDE proxy.example'] });
  assert.deepEqual(await flags('pool:auto'), { webrtc: both, rules: ['MAP * ~NOTFOUND', ...local] });
  assert.deepEqual(await flags('direct'), { webrtc: [], rules: undefined });
  assert.deepEqual(await flags('socks4://proxy.example:1080'), { webrtc: both, rules: undefined }, 'a SOCKS4 proxy is given addresses');
  const pac = await flags(undefined, { default: 'direct', rules: [{ match: ['*.shop.example'], server: 'http://proxy.example:8080' }] });
  // Our "*.shop.example" covers shop.example as well; Chromium's does not, so the domain stands beside it.
  assert.deepEqual(pac.webrtc, both);
  assert.deepEqual(pac.rules, ['MAP shop.example ~NOTFOUND', 'MAP *.shop.example ~NOTFOUND', ...local, 'EXCLUDE proxy.example'], 'only what the rules send to a proxy');
});

test('#60: Gecko keeps WebRTC when direct and has none, nor local lookups, behind a proxy', () => {
  const root = temp(), persona = loadOrCreatePersona('g', root, { region: 'US' });
  removeDir(root);
  const direct = buildNonChromiumPrefs(persona, false), proxied = buildNonChromiumPrefs(persona, true);
  assert.equal('media.peerconnection.enabled' in direct, false);
  assert.deepEqual([proxied['media.peerconnection.enabled'], proxied['network.dns.disablePrefetch'], proxied['network.proxy.socks_remote_dns']], [false, true, true]);
});

test('#60: the listing compares who looks names up with where the traffic leaves, for proxied profiles only', async () => {
  const root = temp();
  identityLedger.clear();
  try {
    assert.match(dnsEchoUrl(), /^http:\/\/[0-9a-f]{32}\.edns\.ip-api\.com\/json$/);
    assert.notEqual(dnsEchoUrl(), dnsEchoUrl());
    for (const bad of ['', '[]', '{"dns":{}}', '{"dns":{"ip":"<b>","geo":"x"}}']) assert.equal(parseDnsEcho(bad), undefined);
    const listing = async (proxy: string, geo: string, more: Record<string, unknown> = {}) => {
      const asked: string[] = [];
      const config = { browser: { userDataDir: root }, network: { checkEgress: true, ...more }, profiles: { p: { geo: 'US', proxy } } } as unknown as AppConfig;
      const answer = (async (url: string) => {
        asked.push(String(url));
        return new Response(String(url).includes('edns') ? JSON.stringify({ dns: { ip: '198.51.100.53', geo } }) : String(url).includes('ipinfo') ? '{"ip":"203.0.113.5","country":"JP"}' : '');
      }) as unknown as typeof fetch;
      const [row] = await new ProfileReport(config, { counts: async () => new Map(), route: () => undefined, sessionFetch: () => answer, openContext: () => undefined }).list('p');
      return { dns: (row.egress as { dns?: unknown } | undefined)?.dns, asked: asked.some(url => url.includes('edns')) };
    };
    assert.deepEqual((await listing('http://127.0.0.1:9', 'Japan - NTT')).dns, { resolver: '198.51.100.53', country: 'JP', status: 'match' });
    assert.deepEqual((await listing('http://127.0.0.1:9', 'South Korea - KT')).dns, { resolver: '198.51.100.53', country: 'KR', status: 'mismatch' });
    assert.deepEqual((await listing('http://127.0.0.1:9', 'Atlantis')).dns, { resolver: '198.51.100.53', status: 'unknown' });
    assert.deepEqual(await listing('direct', 'Japan - NTT'), { dns: undefined, asked: false });
    assert.deepEqual(await listing('http://127.0.0.1:9', 'Japan - NTT', { checkDns: false }), { dns: undefined, asked: false });
    assert.throws(() => networkSettings({ checkDns: 'no' }), /network\.checkDns/);
  } finally { identityLedger.clear(); removeDir(root); }
});

test('#60: a drift inside one country is a drift, and what to do about it is said', async () => {
  const root = temp();
  identityLedger.clear();
  try {
    loadOrCreatePersona('p', join(root, 'profiles', 'p'), { region: 'US' });
    const listing = async (timezone: string, realigning: boolean) => {
      const config = { browser: { userDataDir: root }, network: { checkEgress: true, checkDns: false }, profiles: { p: { geo: 'auto', proxy: 'pool:auto' } } } as unknown as AppConfig;
      const answer = (async (url: string) => new Response(String(url).includes('ipinfo') ? JSON.stringify({ ip: '203.0.113.5', country: 'US', timezone }) : '')) as unknown as typeof fetch;
      return (await new ProfileReport(config, { counts: async () => new Map([['p', 1]]), route: () => 'node-1', region: () => 'US', realigning: () => realigning, sessionFetch: () => answer, openContext: () => undefined }).list('p'))[0] as { geoAlignment: string; driftAction?: string };
    };
    assert.equal((await listing('America/Los_Angeles', false)).geoAlignment, 'aligned');
    const signedIn = await listing('America/New_York', false);
    assert.equal(signedIn.geoAlignment, 'drift', 'the measured exit, not the label of the node');
    assert.match(signedIn.driftAction!, /--park p/);
    assert.match((await listing('America/New_York', true)).driftAction!, /starts again/);
  } finally { identityLedger.clear(); removeDir(root); }
});

test('#60: live, a proxied browser asks this machine for no site name and shows no address over WebRTC', { skip: chromium ? false : 'No Chromium on this host' }, async () => {
  const root = temp(), proxy = await listen(sites()), here = await listen(createServer((_req, res) => res.end('<title>here</title>')));
  const config = { browser: { headless: true }, proxy: { default: `http://localhost:${port(proxy)}`, rules: [{ match: ['127.0.0.1', 'localhost'], server: 'direct' }] }, profiles: { p: {}, fixed: { proxy: `http://127.0.0.1:${port(proxy)}` } }, network: networkSettings(undefined) } as unknown as AppConfig;
  try {
    for (const profile of ['p', 'fixed']) {
      const log = join(root, `${profile}.json`);
      const options = await chromeLaunchOptions(config, profile, chromium, async () => 0);
      const context = await playwright.launchPersistentContext(join(root, profile), { ...options, args: [...options.args, '--no-sandbox', `--log-net-log=${log}`] });
      try {
        const page = context.pages()[0] ?? await context.newPage();
        await page.goto('http://shop.example/');
        await sleep(300);
        const candidates = await page.evaluate(async () => {
          const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:9' }] }), found: string[] = [];
          peer.createDataChannel('x');
          peer.onicecandidate = event => { if (event.candidate) found.push(event.candidate.candidate); };
          await peer.setLocalDescription(await peer.createOffer());
          await new Promise(resolve => setTimeout(resolve, 800));
          return found;
        });
        const own = Object.values(networkInterfaces()).flat().map(item => item!.address);
        assert(!candidates.some(line => own.some(address => line.includes(address)) || / udp /i.test(line)), candidates.join('\n'));
        if (profile === 'p') { await page.goto(`http://127.0.0.1:${port(here)}/`); assert.equal(await page.title(), 'here', 'what goes direct still works'); }
      } finally { await context.close(); }
      const text = readFileSync(log, 'utf8');
      const types = (JSON.parse(text.trimEnd().endsWith('}') ? text : `${text.trimEnd().replace(/,$/, '')}]}`) as { constants: { logEventTypes: Record<string, number> }; events: Array<{ type: number; params?: { host?: string } }> });
      const { HOST_RESOLVER_MANAGER_JOB: job, HOST_RESOLVER_MANAGER_REQUEST: request } = types.constants.logEventTypes;
      const asked = types.events.filter(event => event.type === job || event.type === request).map(event => event.params?.host ?? '');
      assert(types.events.length > 100 && !asked.some(host => /example/.test(host)), `names this machine's resolver was asked for: ${asked.join(', ')}`);
    }
  } finally { proxy.closeAllConnections(); proxy.close(); here.close(); removeDir(root); }
});

test('#60: live, an anonymous profile rotated to another country comes back with its identity; a signed-in one stays and is reported', { skip: chromium ? false : 'No Chromium on this host' }, async () => {
  const root = temp(), core = fakeCore();
  identityLedger.clear();
  const settingsFile = join(root, 'settings.json'), form = join(root, 'form.json');
  writeFileSync(settingsFile, JSON.stringify({ uiLanguage: 'en', network: { subscriptions: ['https://feed.example/x'], checkEgress: false }, profiles: { anon: { geo: 'auto', proxy: 'pool:auto', cookies: { anonymous: true } }, member: { geo: 'auto', proxy: 'pool:auto' } } }));
  writeFileSync(form, JSON.stringify({ settingsFile, browser: { headless: true, userDataDir: join(root, 'data'), restoreWorkspace: false, settleMs: 20 }, audit: { directory: join(root, 'audit'), captureScreenshots: false } }));
  const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
  const audit = new AuditLog(config.audit.directory), events: Array<{ action: string; detail?: { profile?: unknown } }> = [];
  const record = audit.record.bind(audit);
  audit.record = event => { events.push(event as (typeof events)[number]); return record(event); };
  const capabilities = await createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  const state = runtimeStateOf<RuntimeState>(runtime)!, pool = state.networkPool!;
  Object.assign((pool as unknown as { deps: object }).deps, { launch: core.launch, fetch: async () => new Response(feed) });
  const agent: Actor = { agent: 'codex', source: 'declared', transport: 'mcp-http' };
  const open = async (profile: string) => await runAs(agent, async () => (await runtime.tabs('new', undefined, 'http://shop.example/', { profile }) as { id: number }).id);
  const navigate = async (id: number, profile: string) => await runAs(agent, () => runtime.navigateAction(id, 'url', 'http://shop.example/next', { profile }));
  const presented = async (id: number) => await (await runtime.getPage(id)).evaluate(() => [Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.languages[0], document.title.split(',')[0]]);
  const US = ['America/Los_Angeles', 'en-US', 'en-US'], JP = ['Asia/Tokyo', 'ja-JP', 'ja-JP'];
  const listed = async (name: string) => (await runtime.profiles(name))[0] as { geoAlignment: string; driftAction?: string };
  try {
    const anon = await open('anon'), member = await open('member');
    // The account chooses first (#325), and takes the first of the two nodes.
    assert.deepEqual([await presented(anon), await presented(member)], [JP, US], 'the node\'s region, known only once the pool runs');

    // Someone typed into the page: it is not taken away under them, and the listing says what is waited for.
    const typed = await runtime.getPage(anon);
    await typed.locator('#name').fill('half a form');
    assert.equal(await pool.rotate('anon'), true);
    await sleep(300);
    assert.deepEqual(await presented(anon), JP);
    const waiting = await listed('anon');
    assert.deepEqual([waiting.geoAlignment, /starts again/.test(waiting.driftAction ?? '')], ['drift', true]);

    // Its next navigation, once nothing is typed, is made with the identity of the new exit, in the same tab.
    await (await runtime.getPage(anon)).locator('#name').fill('');
    await navigate(anon, 'anon');
    assert.deepEqual(await presented(anon), US);
    assert(events.some(event => event.action === 'persona.realign' && event.detail?.profile === 'anon'));
    assert.deepEqual([(await listed('anon')).geoAlignment, (await listed('anon')).driftAction], ['aligned', undefined]);

    // While its browser is ended for the next exit, whoever opens a page waits, and has the new browser (#358).
    const engines = state.externalEngines, closeProfile = engines.closeProfile.bind(engines);
    engines.closeProfile = async name => { await sleep(500); return await closeProfile(name); };
    state.observedAt.clear();
    assert.equal(await pool.rotate('anon'), true);
    for (let i = 0; i < 100 && !state.updatingProfiles.has('anon'); i++) await sleep(20);
    assert(state.updatingProfiles.has('anon'), 'its browser is being ended');
    assert.deepEqual(await presented(await open('anon')), JP);
    engines.closeProfile = closeProfile;

    const signedIn = await runtime.getPage(member);
    await signedIn.evaluate(() => { document.cookie = 'session=1'; });
    assert.equal(await pool.rotate('member'), true);
    await navigate(member, 'member');
    assert.equal(await runtime.getPage(member), signedIn, 'the same browser and page');
    assert.deepEqual([await presented(member), await signedIn.evaluate(() => document.cookie)], [US, 'session=1']);
    const drift = await listed('member');
    assert.equal(drift.geoAlignment, 'drift');
    assert.match(drift.driftAction!, /--park member/);
  } finally { await runtime.close(); await capabilities.close?.(); core.close(); identityLedger.clear(); removeDir(root); }
});
