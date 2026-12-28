import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { describeProfiles, proxyPlan, routeFor, usesProxy } from '../src/profiles.js';
import { detectTun, probeEgress } from '../src/browser/network/egress.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { feedKey } from '../src/browser/network/nodeResolvers.js';
import { distinctNodes, parseSubscription } from '../src/browser/network/subscriptions.js';
import { nodeCache } from '../src/browser/network/runtime.js';
import { fakeSecretStore, filesWith } from './fixtures/secretStores.js';
import { NetworkPool } from '../src/browser/network/Pool.js';
import type { LaunchCore } from '../src/browser/network/mihomo.js';
import { Turns } from '../src/browser/network/turns.js';
import { clash, poolLab, waitFor } from './fixtures/poolLab.js';

const feed = `
external-controller: 0.0.0.0:9999
proxies:
  - { name: US A, region: US, type: http, server: a.example, port: 8080, password: node-secret }
  - { name: US B, region: US, type: http, server: b.example, port: 8080 }
  - { name: JP A, region: JP, type: http, server: c.example, port: 8080 }
`;
const url = 'https://subscription.example/access?key=subscription-secret';

test('only local settings accept subscription credentials, and profile descriptions do not expose them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-net-config-'));
  try {
    const form = join(dir, 'form.json');
    const settingsFile = join(dir, 'settings.json');
    await writeFile(form, JSON.stringify({ settingsFile, network: { subscriptions: ['https://must-not-be-loaded.example/secret'] } }));
    assert.deepEqual(loadConfig('desktop', { form, quiet: true }).network?.subscriptions, []);
    await writeFile(settingsFile, JSON.stringify({ network: { subscriptions: [url] }, profiles: { test: { proxy: 'pool:US A' } } }));
    const config = loadConfig('desktop', { form, quiet: true });
    assert.deepEqual(config.network?.subscriptions, [url]);
    assert.deepEqual(proxyPlan(config, 'test'), { mode: 'pool', selector: 'US A' });
    assert(usesProxy(config, 'test'));
    assert.equal(routeFor(config, 'test', 'http://127.0.0.1:9999/').server.kind, 'direct');
    assert.equal(describeProfiles(config, dir).find(p => p.name === 'test')?.proxy, 'pool:named');
    assert.throws(() => networkSettings({ subscriptions: ['ssh://secret.example/disclose-me'] }), error => {
      return !String(error).includes('disclose-me') && String(error).includes('subscriptions[0]');
    });
  } finally { await rm(dir, { force: true, recursive: true }); }
});

test('Clash YAML and common plain or base64 share links yield nodes only', () => {
  const parsed = parseSubscription(feed);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].region, 'US');
  assert.equal(parsed[0].proxy.name, parsed[0].id);
  assert.equal(parsed[0].proxy.password, 'node-secret');
  assert(!JSON.stringify(parsed).includes('external-controller'));
  const vmess = Buffer.from(JSON.stringify({ ps: 'VM', add: 'vm.example', port: '443', id: '00000000-0000-0000-0000-000000000000', net: 'ws', tls: 'tls' })).toString('base64');
  const ss = Buffer.from('aes-128-gcm:has:colons').toString('base64url');
  const links = [`ss://${ss}@ss.example:443#SS`, `vmess://${vmess}`, 'vless://id@vl.example:443?security=tls#VL', 'trojan://pass@tr.example:443#TR', 'hy2://pass@hy.example:443#HY', 'https://user:pass@http.example:8443#HTTP'].join('\n');
  const plain = parseSubscription(links);
  assert.deepEqual(plain.map(node => node.proxy.type), ['ss', 'vmess', 'vless', 'trojan', 'hysteria2', 'http']);
  assert.equal(plain[0].proxy.password, 'has:colons');
  assert(plain[1].proxy.tls);
  assert.deepEqual(parseSubscription(Buffer.from(links).toString('base64')), plain);
  assert.deepEqual(parseSubscription('proxies: malformed'), []);
});

async function waitUntil(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await sleep(15);
  assert(check(), 'network state did not settle');
}

test('managed pool pins routes, fails over only within the region, reloads feeds, restarts and shuts down', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-net-pool-'));
  const [a, b, c] = distinctNodes(parseSubscription(feed).map(node => ({ ...node, feed: feedKey(url) }))).map(node => node.id);
  const health = new Set([a, b, c]);
  const events: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const picks = new Map<string, string>();
  let restarts = 0, stops = 0, reloads = 0, downloads = 0;
  let config = feed, offline = false;
  let crash: (() => void) | undefined;
  const launch: LaunchCore = async options => {
    crash = options.crashed;
    const parsed = JSON.parse(await readFile(options.file, 'utf8'));
    assert.equal(parsed['external-controller'], `127.0.0.1:${options.port}`);
    assert(parsed.listeners.every((item: { listen: string }) => item.listen === '127.0.0.1'));
    assert.equal(parsed.secret, options.secret);
    assert.deepEqual(parsed.rules, ['MATCH,REJECT']);
    assert.equal(parsed.proxies, undefined, 'the file on disk names no node; the core gets them over its API (#113)');
    restarts++;
    return { stop: async () => { stops++; }, request: async (path, body) => {
      if (path.startsWith('/configs')) { reloads++; assert(!JSON.stringify(body).includes('subscription-secret')); return new Response(null, { status: 204 }); }
      if (path.includes('/delay?')) return health.has(path.split('/')[2]) ? Response.json({ delay: 10 }) : new Response(null, { status: 504 });
      picks.set(path, (body as { name: string }).name);
      return new Response(null, { status: 204 });
    } };
  };
  const settings = networkSettings({ subscriptions: [url], failover: 'same-region' });
  const selectors = new Map([['auto', 'auto'], ['named', 'JP A']]);
  const { store } = fakeSecretStore(dir, join(dir, 'os-keys'));
  const deps = { launch, cache: nodeCache(store, dir), healthMs: 50, refreshMs: 100, retryMs: 10, log: (event: typeof events[number]) => events.push(event), fetch: async () => {
    downloads++;
    if (offline) throw new Error(`fetch failed for ${url}`);
    return new Response(config);
  } };
  const pool = new NetworkPool(dir, settings, selectors, deps);
  try {
    const port = await pool.endpoint('auto');
    assert.notEqual(port, await pool.endpoint('named'));
    assert.equal(picks.get('/proxies/wm-auto'), a);
    assert.equal(picks.get('/proxies/wm-named'), c);
    health.delete(a);
    await waitUntil(() => pool.selected('auto') === b);
    assert(events.some(item => item.action === 'network.node_changed' && item.detail.profile === 'auto' && item.detail.from === a && item.detail.to === b));
    health.delete(b);
    await sleep(125);
    assert.equal(pool.selected('auto'), b, 'do not fail over across regions');
    health.add(b);
    health.add(a);
    config = feed.replace('a.example', 'a2.example');
    const loaded = reloads;
    await waitUntil(() => reloads > loaded);
    assert.equal(restarts, 1, 'refresh reloads the live kernel');
    crash?.();
    await waitUntil(() => restarts === 2 && pool.selected('auto') === b);
    assert.equal(await pool.endpoint('auto'), port);
    assert(downloads > 1);
    assert(!JSON.stringify(events).includes('secret'));
    assert.deepEqual(filesWith(dir, [url, 'a2.example', 'subscription-secret', 'node-secret']), [], 'nodes and subscription are nowhere in plain text');
  } finally { await pool.close(); }
  assert.equal(stops, 1);
  offline = true;
  const reopened = new NetworkPool(dir, settings, selectors, deps);
  try {
    await reopened.endpoint('auto');
    assert.equal(reopened.selected('auto'), b, 'the last-good nodes and pin survive an offline restart');
    assert(events.some(item => item.action === 'network.subscription_failed' && item.detail.subscription === 1));
    assert(!JSON.stringify(events).includes('secret'));
  } finally { await reopened.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a core that refuses its nodes is stopped, and the profile keeps a closed route', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-net-refused-'));
  const events: string[] = [];
  let accept = false, stops = 0;
  const launch: LaunchCore = async () => ({ stop: async () => { stops++; }, request: async path => path.startsWith('/configs') && !accept
    ? new Response(null, { status: 400 }) : path.includes('/delay?') ? Response.json({ delay: 5 }) : new Response(null, { status: 204 }) });
  const pool = new NetworkPool(dir, networkSettings({ subscriptions: [url] }), new Map([['p', 'auto']]), { launch, retryMs: 20, log: event => events.push(event.action), fetch: async () => new Response(feed) });
  try {
    assert(await pool.endpoint('p') > 0);
    assert.equal(pool.status().state, 'failed');
    assert.equal(pool.selected('p'), undefined);
    assert(stops > 0 && events.includes('network.config_rejected'));
    accept = true;
    await waitUntil(() => pool.status().state === 'running');
    assert(pool.selected('p'));
  } finally { await pool.close(); await rm(dir, { recursive: true, force: true }); }
});

test('egress compares IPs and reports unavailable separately; only active TUN routes are flagged', async () => {
  const egress = await probeEgress(async url => url.includes('ipip') ? 'IP\uff1a203.0.113.1' : '{"ip":"198.51.100.3"}');
  assert.equal(egress.domestic, '203.0.113.1');
  assert.equal(egress.international, '198.51.100.3');
  assert.equal(egress.mismatch, true);
  assert.equal((await probeEgress(async url => url.includes('ipip') ? 'IP: 2001:db8::1' : '{"ip":"2001:0db8::0001"}')).mismatch, false);
  assert.equal((await probeEgress(async () => 'no result')).mismatch, null);
  assert.deepEqual(detectTun([
    { prefix: '0.0.0.0/0', family: 'IPv4', adapter: 'Wi-Fi', metric: 5 },
    { prefix: '0.0.0.0/0', family: 'IPv4', adapter: 'Meta', metric: 15 },
    { prefix: '0.0.0.0/1', family: 'IPv4', adapter: 'Clash', metric: 5 },
    { prefix: '10.0.0.0/8', family: 'IPv4', adapter: 'sing-box', metric: 5 }
  ]), ['Clash']);
});

test('#220 a subscription keeps all its nodes, also the ones behind the 512th', () => {
  const many = Array.from({ length: 1500 }, (_, i) => `  - { name: US ${i}, region: US, type: http, server: n${i}.example, port: 8080 }`).join('\n');
  const nodes = distinctNodes(parseSubscription(`proxies:\n${many}`));
  assert.equal(nodes.length, 1500);
  assert.equal(nodes.at(-1)?.name, 'US 1499');
});

test('#357: a source that fails is asked again soon, then less and less often, and the others keep their time', async t => {
  let now = 1_700_000_000_000;
  const clock = t.mock.method(Date, 'now', () => now), hour = 3_600_000, turns = new Turns(5000);
  const read = (source: string, good: boolean) => turns.take(source, async () => good);
  await read('good', true);
  await read('bad', false);
  const asked: number[] = [];
  // Once a minute the pool looks whose turn it is, here for six hours.
  for (let minute = 1; minute <= 360; minute++) {
    now += 60_000;
    assert.equal(turns.due('good', hour), minute >= 60);
    if (turns.due('bad', hour)) { asked.push(minute); await read('bad', false); }
  }
  assert.deepEqual(asked, [1, 2, 3, 4, 6, 9, 15, 26, 48, 91, 151, 211, 271, 331], 'a minute later at first, and in the end once in an interval');
  await read('bad', true);
  assert.equal(turns.due('bad', hour), false, 'one that can be read again has the time of the others');
  clock.mock.restore();

  // The same in a pool: one provider is gone while the pool starts, and comes back.
  const other = 'https://second.example/sub', web: Record<string, string | undefined> = { [url]: clash('US 1|us.example') };
  const s = await poolLab({ subscriptions: [url, other] }, [['account', 'auto']], { web, times: { retryMs: 20, healthMs: 20 } });
  const times = (address: string) => s.asked.filter(({ url }) => url === address).length;
  try {
    await s.pool.endpoint('account');
    assert.equal(s.at('account'), 'US 1', 'the nodes of the one serve meanwhile');
    web[other] = clash('US 2|us2.example');
    await waitFor(() => s.pool.nodes().length === 2, 'the second subscription is read when it is back');
    const once = times(other);
    assert.ok(once >= 2, 'it was asked in vain before');
    await sleep(200);
    assert.deepEqual([times(url), times(other)], [1, once], 'neither is asked again before its interval is over');
  } finally { await s.done(); }
});
