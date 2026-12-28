import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AdaptiveResolvers, checkResolver } from '../src/browser/network/adaptiveResolvers.js';
import { feedKey, resolverPlan } from '../src/browser/network/nodeResolvers.js';
import { NetworkPool } from '../src/browser/network/Pool.js';
import { networkSettings } from '../src/core/networkSettings.js';

const subscription = 'https://private.invalid/feed';
const host = 'one.node.test';
const servers = ['udp://127.0.0.1:5301', 'udp://127.0.0.1:5302'];
const rules = [{ subscription, suffixes: ['node.test'], servers, bootstrap: [] }];
const node = (id: string, server = host) => ({ id, name: id, proxy: { server }, feed: feedKey(subscription) });
const nodes = [node('a'), node('b')];
const signal = new AbortController().signal;
const plan = () => resolverPlan(nodes, rules, [subscription]);

test('adaptive DNS: one measurement per failed host; original rule survives recovery', async () => {
  let now = 0, recovered = false;
  const calls: string[] = [];
  const health = new AdaptiveResolvers(async (name, server) => {
    calls.push(name);
    return recovered || server === servers[1] ? 'answered' : 'timeout';
  }, () => now);
  const run = async () => {
    const value = plan();
    const status = await health.adapt(value, signal);
    return { status, applied: value.dns!['nameserver-policy'][host] };
  };
  await run();
  health.observe(nodes, new Set(['a']));
  await run();
  assert.equal(calls.length, 0, 'healthy sibling does not trigger probes');
  health.observe(nodes, new Set());
  assert.deepEqual(await run(), { status: { checkedHosts: 1, reducedHosts: 1 }, applied: [servers[1]] });
  assert.deepEqual((await run()).applied, [servers[1]]);
  assert.deepEqual(calls, [host, host]);
  health.observe(nodes, new Set(['b']));
  recovered = true;
  now = 299_999;
  assert.equal((await run()).applied.length, 1);
  now++;
  assert.deepEqual((await run()).applied, servers);
  assert.equal(calls.length, 4);
  assert.equal(rules[0].servers.length, 2);
});

test('no probe of conflicts or unmapped names; mixed transports are measured like any other (#81); no removal on ambiguous outcomes', async () => {
  let calls = 0;
  const health = new AdaptiveResolvers(async () => { calls++; return 'timeout'; });
  health.observe(nodes, new Set());
  const conflict = resolverPlan([...nodes, { ...node('c'), feed: 'other' }], rules, [subscription]);
  const mixed = resolverPlan(nodes, [{ ...rules[0], servers: [...servers, 'tls://127.0.0.1'] }]);
  for (const value of [conflict, resolverPlan(nodes)]) assert.equal(await health.adapt(value, signal), undefined);
  assert.equal(calls, 0);
  const mixedTransports = new AdaptiveResolvers(async (_, server) => server.startsWith('tls:') ? 'answered' : 'timeout');
  mixedTransports.observe(nodes, new Set());
  await mixedTransports.adapt(mixed, signal);
  assert.deepEqual(mixed.dns!['nameserver-policy'][host], ['tls://127.0.0.1']);
  const value = plan();
  assert.deepEqual(await health.adapt(value, signal), { checkedHosts: 1, reducedHosts: 0 });
  assert.equal(calls, 2);
  assert.deepEqual(value.dns!['nameserver-policy'][host], servers);
  const refused = new AdaptiveResolvers(async (_, server) => server === servers[0] ? 'unknown' : 'answered');
  refused.observe(nodes, new Set());
  assert.equal((await refused.adapt(plan(), signal))?.reducedHosts, 0);
});

test('a broad outage has a bounded batch; remaining hosts are not starved', async () => {
  const all = Array.from({ length: 9 }, (_, i) => node(String(i), i + '.node.test'));
  let calls = 0;
  const health = new AdaptiveResolvers(async () => { calls++; return 'answered'; }, () => 0);
  health.observe(all, new Set());
  for (const count of [4, 8, 9]) {
    const status = await health.adapt(resolverPlan(all, rules), signal);
    assert.equal(status?.checkedHosts, count);
    assert.equal(calls, count * servers.length);
  }
});

test('real UDP transport: answer, NXDOMAIN, timeout and cancellation on loopback', { timeout: 10_000 }, async () => {
  const socket = createSocket('udp4');
  await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
  const server = 'udp://127.0.0.1:' + socket.address().port;
  let mode = 'ok';
  socket.on('message', (query, peer) => {
    if (mode === 'silent') return;
    let pos = 12;
    while (query[pos]) pos += query[pos] + 1;
    const reply = Buffer.from(query.subarray(0, pos + 5));
    const hasAddress = mode === 'ok' && query.readUInt16BE(pos + 1) === 1;
    reply.writeUInt16BE(mode === 'ok' ? 0x8180 : 0x8183, 2);
    reply.writeUInt16BE(hasAddress ? 1 : 0, 6);
    reply.writeUInt32BE(0, 8);
    const answer = Buffer.from('c00c000100010000003c00047f000001', 'hex');
    socket.send(hasAddress ? Buffer.concat([reply, answer]) : reply, peer.port, peer.address);
  });
  try {
    assert.equal(await checkResolver(host, server, signal), 'answered');
    mode = 'absent';
    assert.equal(await checkResolver(host, server, signal), 'unknown');
    mode = 'silent';
    assert.equal(await checkResolver(host, server, signal), 'timeout');
    const controller = new AbortController();
    const pending = checkResolver(host, server, controller.signal);
    controller.abort();
    assert.equal(await pending, 'unknown');
  } finally { socket.close(); }
});

test('pool adapts only after failed health checks and reports only accepted DNS changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-adaptive-dns-'));
  const events: unknown[] = [];
  const configs: unknown[] = [];
  const settings = networkSettings({ subscriptions: [subscription], resolvers: [{ ...rules[0], subscription: 1 }] });
  let requests = 0, allowReload = false, probes = 0;
  const pool = new NetworkPool(dir, settings, new Map([['a', 'auto']]), {
    healthMs: 20,
    fetch: async () => new Response('proxies:\n  - { name: one, type: http, server: one.node.test, port: 1234 }'),
    checkResolver: async (_, server) => { probes++; return server === servers[1] ? 'answered' : 'timeout'; },
    log: event => events.push(event),
    launch: async options => {
      assert(!(await readFile(options.file, 'utf8')).includes(host), 'the core gets hosts and nodes over its API (#113)');
      let started = false;
      return { stop: async () => {}, request: async (path, body) => {
        if (path.startsWith('/configs')) {
          if (started) requests++;
          if (started && !allowReload) return new Response(null, { status: 400 });
          started = true;
          configs.push(JSON.parse((body as { payload: string }).payload).dns['nameserver-policy'][host]);
        }
        if (path.includes('/delay?') && !allowReload) return new Response(null, { status: 504 });
        return Response.json({ delay: 4 });
      } };
    }
  });
  const until = async (done: () => boolean) => {
    const end = Date.now() + 5000;
    while (!done() && Date.now() < end) await sleep(10);
    assert(done());
  };
  try {
    await Promise.all([pool.endpoint('a'), pool.endpoint('a')]);
    await until(() => requests > 0);
    assert.equal(pool.status().resolvers?.adaptive?.reducedHosts, 0);
    allowReload = true;
    await until(() => pool.status().resolvers?.adaptive?.reducedHosts === 1);
    assert.deepEqual(configs, [servers, [servers[1]]]);
    assert.equal(probes, 2);
    const output = JSON.stringify([pool.status(), events]);
    assert.match(output, /network.resolver_adapted/);
    assert.doesNotMatch(output, /127\.0\.0\.1|private\.invalid|one\.node\.test/);
  } finally {
    await pool.close();
    await rm(dir, { recursive: true, force: true });
  }
});
