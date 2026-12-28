import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { networkSettings } from '../src/core/networkSettings.js';
import { nodeCache } from '../src/browser/network/runtime.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { NetworkPool } from '../src/browser/network/Pool.js';
import { feedKey, resolverPlan, uncoveredHosts } from '../src/browser/network/nodeResolvers.js';
import { parseFeed } from '../src/browser/network/subscriptions.js';
import type { LaunchCore } from '../src/browser/network/mihomo.js';

const A = 'https://provider-a.example/sub?token=a-secret';
const B = 'https://provider-b.example/sub?token=b-secret';

test('network.core and network.resolvers settings accept explicit, verifiable values only', () => {
  const abs = process.platform === 'win32' ? 'C:\\ops\\mihomo.zip' : '/ops/mihomo.gz';
  const core = networkSettings({ core: { archive: abs, sources: ['https://mirror.example/{version}/{file}'], github: false, timeoutSeconds: 60 } }).core!;
  assert.deepEqual(core, { archive: abs, sources: ['https://mirror.example/{version}/{file}'], github: false, timeoutSeconds: 60 });
  assert.equal(networkSettings({ core: {} }).core?.github, true, 'GitHub stays the default origin');
  const pin = 'A'.repeat(64);
  assert.deepEqual(networkSettings({ core: { binary: { path: abs, sha256: pin } } }).core?.binary, { path: abs, sha256: 'a'.repeat(64) });
  for (const [bad, key] of [
    [{ sources: ['http://mirror.example/x'] }, 'sources[0]'],
    [{ sources: ['https://user:pw@mirror.example/x'] }, 'sources[0]'],
    [{ sources: ['https://mirror.example/{arch}'] }, 'sources[0]'],
    [{ archive: 'relative/core.zip' }, 'archive'],
    [{ binary: { path: abs } }, 'binary.sha256'],
    [{ binary: { path: abs, sha256: pin }, sources: ['https://mirror.example/x'] }, 'binary'],
    [{ github: false }, 'no source left'],
    [{ timeoutSeconds: 5 }, 'timeoutSeconds'],
    [{ mirrors: [] }, 'unknown key']
  ] as const) assert.throws(() => networkSettings({ core: bad }), new RegExp(key.replace(/[[\]]/g, '\\$&')));

  const resolvers = networkSettings({ subscriptions: [A, B], resolvers: [
    { subscription: 1, suffixes: ['Edge.Provider-A.test'], servers: ['10.0.0.53', 'udp://[2001:db8::53]:5353', 'https://dns.provider-a.test/dns-query'], bootstrap: ['10.0.0.53'] }
  ] }).resolvers!;
  assert.deepEqual(resolvers, [{ subscription: A, suffixes: ['edge.provider-a.test'], servers: ['udp://10.0.0.53', 'udp://[2001:db8::53]:5353', 'https://dns.provider-a.test/dns-query'], bootstrap: ['10.0.0.53'] }]);
  for (const [bad, key] of [
    [{ subscription: 3, suffixes: ['a.test'], servers: ['10.0.0.1'] }, 'subscription'],
    [{ subscription: 1, suffixes: ['*.a.test'], servers: ['10.0.0.1'] }, 'suffixes\\[0\\]'],
    [{ subscription: 1, suffixes: ['test'], servers: ['10.0.0.1'] }, 'suffixes\\[0\\]'],
    [{ subscription: 1, suffixes: ['a.test'], servers: ['udp://dns.a.test'] }, 'servers\\[0\\]'],
    [{ subscription: 1, suffixes: ['a.test'], servers: ['https://dns.a.test/q#proxy'] }, 'servers\\[0\\]'],
    [{ subscription: 1, suffixes: ['a.test'], servers: ['tls://dns.a.test'] }, 'bootstrap'],
    [{ subscription: 1, suffixes: ['a.test'], servers: ['10.0.0.1'], hosts: {} }, 'unknown key']
  ] as const) assert.throws(() => networkSettings({ subscriptions: [A, B], resolvers: [bad] }), new RegExp(`resolvers\\[0\\]\\.?${key}|resolvers\\[0\\]: ${key}`));
  assert.throws(() => networkSettings({ subscriptions: [A], resolvers: [
    { subscription: 1, suffixes: ['a.test'], servers: ['10.0.0.1'] }, { subscription: 1, suffixes: ['x.a.test'], servers: ['10.0.0.2'] }
  ] }), /overlaps network\.resolvers\[0\]/);
  assert.doesNotThrow(() => networkSettings({ subscriptions: [A, B], resolvers: [
    { subscription: 1, suffixes: ['a.test'], servers: ['10.0.0.1'] }, { subscription: 2, suffixes: ['a.test'], servers: ['10.0.0.2'] }
  ] }), 'two feeds may name the same suffix; a host they share is reported at runtime');
});

const feedA = (host: string) => `
dns:
  nameserver-policy: { "+.provider-a.test": [ "10.9.9.9" ] }
  proxy-server-nameserver: [ "10.9.9.9" ]
external-controller: 0.0.0.0:9090
hosts: { "other.example": 10.0.0.1 }
rules: [ "MATCH,DIRECT" ]
proxies:
  - { name: A1, type: http, server: ${host}, port: 8080, password: node-secret }
  - { name: A2, type: http, server: 192.0.2.10, port: 8080 }
`;
const feedB = (extra = '') => `proxies:\n  - { name: B1, type: http, server: b1.provider-b.example, port: 8080 }\n${extra}`;

test('resolver needs are detected from a feed and only an approved, feed-scoped mapping covers them', () => {
  const parsed = parseFeed(feedA('n1.provider-a.test'));
  assert.equal(parsed.needs.proxyServer, true);
  assert(parsed.needs.patterns.includes('+.provider-a.test'));
  assert(!JSON.stringify(parsed.nodes).match(/nameserver|external-controller|MATCH/), 'the feed\'s DNS, rules and controller are never imported');
  const nodes = parsed.nodes.map(node => ({ ...node, feed: feedKey(A) }));
  assert.equal(uncoveredHosts(nodes, parsed.needs), 1, 'one host name needs the provider resolver; the IP node does not');
  const rules = networkSettings({ subscriptions: [A, B], resolvers: [{ subscription: 1, suffixes: ['provider-a.test'], servers: ['udp://127.0.0.1:5353'] }] }).resolvers;
  assert.equal(uncoveredHosts(nodes, parsed.needs, rules), 0);
  const wrongFeed = networkSettings({ subscriptions: [A, B], resolvers: [{ subscription: 2, suffixes: ['provider-a.test'], servers: ['udp://127.0.0.1:5353'] }] }).resolvers;
  assert.equal(uncoveredHosts(nodes, parsed.needs, wrongFeed), 1, 'a mapping for another feed does not apply');
  assert.equal(uncoveredHosts(parseFeed(feedB()).nodes, parseFeed(feedB()).needs), 0, 'an ordinary feed needs nothing');
  assert.deepEqual(resolverPlan(nodes, [], [A]), { hosts: 0, conflicts: [] }, 'without mappings there is no DNS section');
});

test('pool: approved resolver applies to its feed\'s hosts across bootstrap, refresh and cached restart; conflicts are reported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-net-dns-'));
  const events: Array<{ action: string; detail: Record<string, string | number> }> = [];
  const configs: Array<Record<string, any>> = [];
  let hostA = 'n1.edge.provider-a.test', extraB = '', offline = false;
  const launch: LaunchCore = async options => {
    configs.push(JSON.parse(await readFile(options.file, 'utf8')));
    return { stop: async () => {}, request: async (path, body) => {
      if (path.startsWith('/configs')) configs.push(JSON.parse((body as { payload: string }).payload));
      return path.includes('/delay?') ? Response.json({ delay: 5 }) : new Response(null, { status: 204 });
    } };
  };
  const settings = networkSettings({ subscriptions: [A, B], resolvers: [{ subscription: 1, suffixes: ['provider-a.test'], servers: ['udp://127.0.0.1:5353', 'https://dns.provider-a.test/dns-query'], bootstrap: ['127.0.0.1'] }] });
  const cache = nodeCache(fakeSecretStore(dir, join(dir, 'os-keys')).store, dir);
  const deps = { launch, cache, retryMs: 10, healthMs: 30, refreshMs: 60, log: (event: typeof events[number]) => events.push(event), fetch: async (url: string | URL | Request) => {
    if (offline) throw new Error('offline');
    return new Response(String(url) === A ? feedA(hostA) : feedB(extraB));
  } };
  const latest = () => configs.at(-1)!;
  const until = async (check: () => boolean) => { const end = Date.now() + 8000; while (!check() && Date.now() < end) await sleep(10); assert(check()); };
  let pool = new NetworkPool(dir, settings, new Map([['p', 'auto']]), deps);
  try {
    await pool.endpoint('p');
    const dns = latest().dns;
    assert.deepEqual(dns['nameserver-policy'], { 'n1.edge.provider-a.test': ['udp://127.0.0.1:5353', 'https://dns.provider-a.test/dns-query'] }, 'exact hosts of feed 1 only');
    assert.deepEqual(dns.nameserver, ['system'], 'every other name keeps the system resolver');
    assert.deepEqual(dns['default-nameserver'].sort(), ['127.0.0.1', 'udp://127.0.0.1:5353'], 'the named DoH server is bootstrapped by the approved IPs only');
    assert(!JSON.stringify(dns).includes('10.9.9.9'), 'nothing from the feed\'s own DNS is imported');
    assert.deepEqual(latest().rules, ['MATCH,REJECT']);
    assert.equal(pool.status().resolvers?.hosts, 1);

    hostA = 'n2.edge.provider-a.test';
    await until(() => !!latest().dns?.['nameserver-policy']?.['n2.edge.provider-a.test']);
    assert.equal(latest().dns['nameserver-policy']['n1.edge.provider-a.test'], undefined, 'refresh replaces the policy');

    extraB = '  - { name: B2, type: http, server: n2.edge.provider-a.test, port: 9090 }\n';
    await until(() => events.some(event => event.action === 'network.resolver_conflict'));
    const conflict = events.find(event => event.action === 'network.resolver_conflict')!;
    assert.deepEqual([conflict.detail.subscriptions, conflict.detail.hosts], ['1,2', 1]);
    await until(() => !latest().dns);
    assert.deepEqual(pool.status().resolvers?.conflicts, [{ subscriptions: '1,2', hosts: 1 }]);
    extraB = '';
    await until(() => !!latest().dns?.['nameserver-policy']?.['n2.edge.provider-a.test']);
  } finally { await pool.close(); }
  const cached = cache.read()!;
  assert(!cached.includes('a-secret') && !cached.includes('provider-a.example'), 'the cache keeps a feed key, not the URL');
  offline = true;
  configs.length = 0;
  pool = new NetworkPool(dir, settings, new Map([['p', 'auto']]), deps);
  try {
    await pool.endpoint('p');
    assert.deepEqual(Object.keys(latest().dns['nameserver-policy']), ['n2.edge.provider-a.test'], 'an offline restart keeps the mapping from the cached feed key');
  } finally { await pool.close(); }
  assert(events.some(event => event.action === 'network.subscription_failed'));
  assert(!JSON.stringify(events).includes('secret'));

  // Ordinary feeds without mappings: no DNS section; an unmapped dependency is explained, not imported.
  const plain = await mkdtemp(join(tmpdir(), 'wm-net-dns-plain-'));
  configs.length = 0; events.length = 0; offline = false;
  pool = new NetworkPool(plain, networkSettings({ subscriptions: [A, B] }), new Map([['p', 'auto']]), deps);
  try {
    await pool.endpoint('p');
    assert.equal(latest().dns, undefined);
    const required = events.find(event => event.action === 'network.resolver_required')!;
    assert.deepEqual([required.detail.subscription, required.detail.hosts], [1, 1]);
    assert.deepEqual(pool.status().resolvers?.uncovered, [{ subscription: 1, hosts: 1 }]);
  } finally { await pool.close(); await rm(plain, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }); }
});
