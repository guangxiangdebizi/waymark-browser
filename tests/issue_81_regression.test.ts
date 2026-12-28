import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { mkdtempSync, readFileSync } from 'node:fs';
import https from 'node:https';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import tls from 'node:tls';
import { AdaptiveResolvers, checkResolver } from '../src/browser/network/adaptiveResolvers.js';
import type { LaunchCore } from '../src/browser/network/mihomo.js';
import { feedKey, resolverPlan } from '../src/browser/network/nodeResolvers.js';
import { NetworkPool } from '../src/browser/network/Pool.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { removeDir } from './fixtures/removeDir.js';

const FEED = 'https://provider.example/sub?token=subscription-secret';
const HOST = 'hk1.entry.provider.example';
const signal = () => new AbortController().signal;
type Mode = 'ok' | 'absent' | 'silent' | 'cut';

/** The reply to one DNS question: an A record, or NXDOMAIN; the resolver's own name is 127.0.0.1. */
function reply(query: Buffer, mode: Mode): Buffer {
  let at = 12;
  while (query[at]) at += query[at] + 1;
  const answer = mode === 'ok' && query.readUInt16BE(at + 1) === 1;
  const out = Buffer.from(query.subarray(0, at + 5));
  out.writeUInt16BE(mode === 'ok' ? 0x8180 : 0x8183, 2);
  out.writeUInt16BE(answer ? 1 : 0, 6);
  return answer ? Buffer.concat([out, Buffer.from('c00c000100010000003c00047f000001', 'hex')]) : out;
}

/** DNS over a stream, answering in small pieces, the second question first. */
function streamDns(state: { mode: Mode; asked: number }) {
  return (socket: Socket) => {
    let data = Buffer.alloc(0);
    socket.on('error', () => undefined);
    if (state.mode === 'cut') { socket.destroy(); return; }
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk]);
      const questions: Buffer[] = [];
      for (let at = 0; data.length >= at + 2 && data.length >= at + 2 + data.readUInt16BE(at); at += 2 + data.readUInt16BE(at)) questions.push(data.subarray(at + 2, at + 2 + data.readUInt16BE(at)));
      if (questions.length < 2 || state.mode === 'silent') return;
      state.asked++;
      const bytes = Buffer.concat(questions.reverse().flatMap(question => { const out = reply(question, state.mode); return [Buffer.from([out.length >> 8, out.length & 255]), out]; }));
      socket.write(bytes.subarray(0, 7));
      setTimeout(() => socket.write(bytes.subarray(7)), 15);
    });
  };
}
const listen = async (server: Server) => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); return (server.address() as AddressInfo).port; };
async function bootstrapServer() {
  const socket = createSocket('udp4');
  const names: string[] = [];
  socket.on('message', (query, peer) => {
    const labels: string[] = [];
    for (let at = 12; query[at]; at += query[at] + 1) labels.push(query.subarray(at + 1, at + 1 + query[at]).toString());
    names.push(labels.join('.'));
    socket.send(reply(query, labels.join('.') === 'dns.resolver.test' ? 'ok' : 'absent'), peer.port, peer.address);
  });
  await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
  return { address: `udp://127.0.0.1:${socket.address().port}`, names, close: () => socket.close() };
}

test('#81: tcp and udp resolvers may be named by host when bootstrap addresses look the name up', () => {
  const settings = (servers: string[], bootstrap?: string[]) => networkSettings({ subscriptions: [FEED], resolvers: [{ subscription: 1, suffixes: ['entry.provider.example'], servers, ...(bootstrap ? { bootstrap } : {}) }] });
  const { resolvers } = settings(['tcp://Resolver.example.net:8080', 'udp://dns.example.net'], ['223.5.5.5']);
  assert.deepEqual(resolvers![0].servers, ['tcp://resolver.example.net:8080', 'udp://dns.example.net']);
  const node = { id: 'n', name: 'n', proxy: { server: HOST }, feed: feedKey(FEED) };
  assert.deepEqual(resolverPlan([node], resolvers, [FEED]).dns, {
    enable: true, ipv6: true, 'enhanced-mode': 'normal', 'default-nameserver': ['223.5.5.5'], nameserver: ['system'],
    'nameserver-policy': { [HOST]: ['tcp://resolver.example.net:8080', 'udp://dns.example.net'] }
  });
  assert.throws(() => settings(['tcp://resolver.example.net:8080']), /servers\[0\].*bootstrap/);
  for (const bad of ['tcp://resolver', 'udp://user@dns.example.net', 'tcp://dns.example.net/path', 'tcp://-x.example.net']) assert.throws(() => settings([bad], ['223.5.5.5']), /servers\[0\]/, bad);
});

test('#81: a tcp resolver is asked over tcp; a named one is found through its bootstrap addresses only', async () => {
  const state = { mode: 'ok' as Mode, asked: 0 }, server = createServer(streamDns(state)), port = await listen(server), bootstrap = await bootstrapServer();
  try {
    assert.equal(await checkResolver(HOST, `tcp://127.0.0.1:${port}`, signal()), 'answered');
    assert.equal(await checkResolver(HOST, `tcp://dns.resolver.test:${port}`, signal(), [bootstrap.address]), 'answered');
    assert.deepEqual([...new Set(bootstrap.names)], ['dns.resolver.test'], 'the node host is not asked for there');
    assert.equal(state.asked, 2);
    assert.equal(await checkResolver(HOST, `tcp://other.resolver.test:${port}`, signal(), [bootstrap.address]), 'timeout', 'a resolver that cannot be found gives no answer');
    assert.equal(await checkResolver(HOST, `tcp://localhost.localdomain:${port}`, signal(), []), 'timeout', 'never through the operating system');
    state.mode = 'absent';
    assert.equal(await checkResolver(HOST, `tcp://127.0.0.1:${port}`, signal()), 'unknown', 'NXDOMAIN is an answer');
    for (const mode of ['silent', 'cut'] as const) { state.mode = mode; assert.equal(await checkResolver(HOST, `tcp://127.0.0.1:${port}`, signal()), 'timeout', mode); }
    const controller = new AbortController();
    state.mode = 'silent';
    const pending = checkResolver(HOST, `tcp://127.0.0.1:${port}`, controller.signal);
    controller.abort();
    assert.equal(await pending, 'unknown');
  } finally { server.close(); bootstrap.close(); }
  assert.equal(await checkResolver(HOST, `tcp://127.0.0.1:${port}`, signal()), 'timeout', 'a refused connection');
});

test('#81: a dead tcp resolver is left out while a live one answers', async () => {
  const live = { mode: 'ok' as Mode, asked: 0 }, server = createServer(streamDns(live)), port = await listen(server);
  const gone = createServer(), dead = await listen(gone);
  await new Promise(resolve => gone.close(resolve));
  try {
    const node = { id: 'n', name: 'n', proxy: { server: HOST }, feed: feedKey(FEED) };
    const servers = [`tcp://127.0.0.1:${dead}`, `tcp://127.0.0.1:${port}`];
    const { resolvers } = networkSettings({ subscriptions: [FEED], resolvers: [{ subscription: 1, suffixes: ['entry.provider.example'], servers }] });
    const health = new AdaptiveResolvers();
    health.observe([node], new Set());
    const plan = resolverPlan([node], resolvers, [FEED]);
    assert.deepEqual(await health.adapt(plan, signal()), { checkedHosts: 1, reducedHosts: 1 });
    assert.deepEqual(plan.dns!['nameserver-policy'][HOST], [servers[1]]);
  } finally { server.close(); }
});

const setCa = (tls as unknown as { setDefaultCACertificates?(list: string[]): void; getCACertificates?(): string[] });
const openssl = Boolean(setCa.setDefaultCACertificates) && spawnSync('openssl', ['version']).status === 0;
test('#81: DoT and DoH resolvers are asked over TLS and must prove their name', { skip: openssl ? false : 'needs openssl and tls.setDefaultCACertificates' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-81-tls-')), before = setCa.getCACertificates!();
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=dns.resolver.test', '-addext', 'subjectAltName=DNS:dns.resolver.test']);
  assert.equal(made.status, 0, String(made.stderr));
  const pair = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) };
  const state = { mode: 'ok' as Mode, asked: 0 }, dot = tls.createServer(pair, streamDns(state)), paths: string[] = [];
  dot.on('tlsClientError', () => undefined);
  const doh = https.createServer(pair, (req, res) => {
    const chunks: Buffer[] = [];
    paths.push(`${req.method} ${req.headers.host} ${req.url}`);
    req.on('data', chunk => chunks.push(chunk)).on('end', () => { if (state.mode === 'silent') return; res.writeHead(state.mode === 'absent' ? 503 : 200); res.end(reply(Buffer.concat(chunks), 'ok')); });
  });
  doh.on('tlsClientError', () => undefined);
  const [dotPort, dohPort, bootstrap] = [await listen(dot), await listen(doh), await bootstrapServer()];
  const addresses = [bootstrap.address], doT = `tls://dns.resolver.test:${dotPort}`, doH = `https://dns.resolver.test:${dohPort}/dns-query`;
  try {
    assert.equal(await checkResolver(HOST, doT, signal(), addresses), 'unknown', 'an untrusted certificate is no answer and no silence');
    assert.equal(await checkResolver(HOST, doH, signal(), addresses), 'unknown');
    assert.deepEqual([state.asked, paths], [0, []], 'nothing was asked');
    setCa.setDefaultCACertificates!([...before, pair.cert.toString()]);
    assert.equal(await checkResolver(HOST, doT, signal(), addresses), 'answered');
    assert.equal(await checkResolver(HOST, doH, signal(), addresses), 'answered');
    assert.deepEqual([...new Set(paths)], [`POST dns.resolver.test:${dohPort} /dns-query`]);
    state.mode = 'absent';
    assert.equal(await checkResolver(HOST, doH, signal(), addresses), 'unknown', 'HTTP 503');
    state.mode = 'silent';
    assert.deepEqual(await Promise.all([doT, doH].map(server => checkResolver(HOST, server, signal(), addresses))), ['timeout', 'timeout']);
  } finally {
    setCa.setDefaultCACertificates!(before);
    doh.closeAllConnections(); dot.close(); doh.close(); bootstrap.close(); removeDir(dir);
  }
});

test('#81: failing node hosts get the network.resolvers entry their feed names; it settles them once approved, and nothing is applied unasked', async () => {
  const feed = `
proxies:
  - { name: HK 1, type: http, server: hk1.entry.provider.example, port: 80, password: node-secret }
  - { name: HK 2, type: http, server: hk2.entry.provider.example, port: 80 }
  - { name: JP, type: http, server: jp.direct.provider.example, port: 80 }
  - { name: Own, type: http, server: own.example, port: 80 }
dns:
  default-nameserver: [223.5.5.5, "tls://1.12.12.12:853", system]
  nameserver-policy:
    "+.entry.provider.example,geosite:cn": ["tcp://resolver.provider.example:8080", "system"]
    "own.example": "https://doh.provider.example/personal-secret"
    "jp.direct.provider.example": ["udp://192.0.2.53"]
    "+.unused.example": ["udp://192.0.2.54"]
`;
  const run = async (resolvers: unknown[], healthy: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'wm-81-')), events: unknown[] = [], configs: Array<Record<string, unknown> & { proxies: Array<{ name: string; server: string }> }> = [];
    // The core gets hosts and nodes over its API, never in the file on disk (#113).
    const launch: LaunchCore = async () => ({ stop: async () => {}, request: async (path, body) => {
      if (path.startsWith('/configs')) configs.push(JSON.parse((body as { payload: string }).payload));
      return path.includes('/delay?') && healthy.includes(configs.at(-1)!.proxies.find(node => path.includes(node.name))!.server) ? Response.json({ delay: 5 }) : new Response(null, { status: path.includes('/delay?') ? 504 : 204 });
    } });
    const pool = new NetworkPool(dir, networkSettings({ subscriptions: [FEED], resolvers }), new Map([['p', 'auto']]), { launch, fetch: async () => new Response(feed), checkResolver: async () => 'unknown', log: event => events.push(event) });
    try { await pool.endpoint('p').catch(() => undefined); await sleep(10); return { status: pool.status(), dns: configs[0].dns, events: JSON.stringify(events) }; }
    finally { await pool.close(); removeDir(dir); }
  };
  const first = await run([], ['jp.direct.provider.example']);
  assert.deepEqual(first.status.resolvers?.suggested, [
    { subscription: 1, hosts: 2, suffixes: ['entry.provider.example'], servers: ['tcp://resolver.provider.example:8080'], bootstrap: ['223.5.5.5', '1.12.12.12'], withheld: 1 },
    { subscription: 1, hosts: 1, suffixes: ['own.example'], servers: [], bootstrap: [], withheld: 1 }
  ], 'only hosts that fail; a path that may be a personal token is not repeated');
  assert.equal(first.dns, undefined, 'the feed\'s settings are shown, not used');
  assert(!/secret/.test(JSON.stringify(first.status) + first.events) && !/provider\.example/.test(first.events));

  const { subscription, suffixes, servers, bootstrap } = first.status.resolvers!.suggested![0];
  const second = await run([{ subscription, suffixes, servers, bootstrap }], []);
  assert.deepEqual((second.dns as Record<string, unknown>)['nameserver-policy'], { 'hk1.entry.provider.example': servers, 'hk2.entry.provider.example': servers });
  assert.deepEqual(second.status.resolvers?.suggested?.map(item => item.suffixes), [['own.example'], ['jp.direct.provider.example']]);
});
