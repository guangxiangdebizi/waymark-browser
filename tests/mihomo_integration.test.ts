import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startMihomo, type Core, type LaunchCore } from '../src/browser/network/mihomo.js';
import { installMihomo } from '../src/browser/network/coreInstall.js';
import { NetworkPool } from '../src/browser/network/Pool.js';
import { networkSettings } from '../src/core/networkSettings.js';

test('real Mihomo serves distinct profiles through managed listeners and stops on close', { skip: !process.env.WAYMARK_TEST_MIHOMO, timeout: 150000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-mihomo-e2e-'));
  const env = process.env.WAYMARK_TEST_MIHOMO;
  let pool: NetworkPool | undefined;
  const upstream = (name: string) => {
    const server = createServer((req, res) => {
      if (req.url?.includes('/health')) res.writeHead(204).end();
      else res.end(name);
    });
    server.on('connect', (_, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.once('data', chunk => {
        if (chunk.toString().includes('/health')) socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
        else socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${name.length}\r\nConnection: close\r\n\r\n${name}`);
      });
    });
    return server;
  };
  const first = upstream('first');
  const second = upstream('second');
  const fixtures = [first, second];
  const port = (server: ReturnType<typeof createServer>) => (server.address() as { port: number }).port;
  const via = (proxyPort: number) => new Promise<string>((resolve, reject) => {
    const req = get({ host: '127.0.0.1', port: proxyPort, path: 'http://local-fixture.test/check', headers: { host: 'local-fixture.test' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk.toString(); });
      res.on('end', () => res.statusCode === 200 ? resolve(text) : reject(new Error(`Proxy HTTP ${res.statusCode}`)));
    });
    req.setTimeout(3000, () => req.destroy(new Error('Proxy timed out')));
    req.on('error', reject);
  });
  try {
    await Promise.all(fixtures.map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))));
    // WAYMARK_TEST_MIHOMO=1 exercises the production downloader and pinned checksum, or provide an existing binary.
    const binary = env === '1' ? await installMihomo(dir) : env!;
    const subscriptions = 'https://provider.test/not-a-real-secret';
    let feed = `proxies:\n  - { name: first, type: http, server: 127.0.0.1, port: ${port(first)} }\n  - { name: second, type: http, server: 127.0.0.1, port: ${port(second)} }\n`;
    pool = new NetworkPool(dir, networkSettings({ subscriptions: [subscriptions] }), new Map([['a', 'first'], ['b', 'second']]), {
      launch: startMihomo(binary), fetch: async () => new Response(feed), healthUrl: 'http://local-fixture.test/health', refreshMs: 150
    });
    const a = await pool.endpoint('a');
    const b = await pool.endpoint('b');
    assert.notEqual(a, b);
    assert.equal(await via(a), 'first');
    assert.equal(await via(b), 'second');
    feed = feed.replace(String(port(first)), String(port(second)));
    const deadline = Date.now() + 5000;
    while (await via(a).catch(() => '') !== 'second') {
      assert(Date.now() < deadline, 'refreshed subscription must update the live listener');
      await sleep(50);
    }
    assert.equal(await pool.endpoint('a'), a, 'reload keeps the same port');
    await pool.close();
    pool = undefined;
    await assert.rejects(via(a), { code: 'ECONNREFUSED' });
  } finally {
    await pool?.close();
    for (const server of fixtures) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

/** The bytes of an address in an answer. */
const bytesOf = (ip: string) => ip.includes(':')
  ? Buffer.from(new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::').map((half, i, halves) => { const words = half ? half.split(':') : []; return i ? [...Array<string>(8 - words.length - (halves[0] ? halves[0].split(':').length : 0)).fill('0'), ...words] : words; }).flat().map(word => word.padStart(4, '0')).join(''), 'hex')
  : Buffer.from(ip.split('.').map(Number));

/** A UDP resolver that knows some names, each by what it says the first time it is asked, the second time and so on; every other name is NXDOMAIN. */
function fixtureResolver(names: Record<string, (time: number) => string>) {
  const socket = createSocket('udp4');
  const queried: string[] = [];
  socket.on('message', (query, peer) => {
    const labels: string[] = [];
    let at = 12;
    while (query[at]) { labels.push(query.subarray(at + 1, at + 1 + query[at]).toString()); at += query[at] + 1; }
    const question = query.subarray(12, at + 5);
    const asked = labels.join('.').toLowerCase();
    const type = query.readUInt16BE(at + 1), known = Object.hasOwn(names, asked);
    const ip = known ? names[asked](queried.filter(name => name === asked).length) : '';
    const data = ip && type === (ip.includes(':') ? 28 : 1) ? bytesOf(ip) : undefined;
    if (known ? data : true) queried.push(asked);
    // It holds for a second, so that whoever says something else the next time is asked again.
    const answer = data ? Buffer.concat([Buffer.from([0xc0, 0x0c, 0, type, 0, 1, 0, 0, 0, 1, 0, data.length]), data]) : Buffer.alloc(0);
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(known ? 0x8180 : 0x8183, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answer.length ? 1 : 0, 6);
    socket.send(Buffer.concat([header, question, answer]), peer.port, peer.address);
  });
  return { socket, queried, ready: new Promise<number>(resolve => socket.bind(0, '127.0.0.1', () => resolve(socket.address().port))) };
}

test('real Mihomo resolves a node host only through the approved feed-scoped resolver (issue #51)', { skip: !process.env.WAYMARK_TEST_MIHOMO, timeout: 150000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-mihomo-dns-'));
  const env = process.env.WAYMARK_TEST_MIHOMO;
  const host = 'node.approved-only.test';
  const dns = fixtureResolver({ [host]: () => '127.0.0.1' });
  const upstream = createServer((req, res) => { if (req.url?.includes('/health')) res.writeHead(204).end(); else res.end('resolved'); });
  upstream.on('connect', (_, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', chunk => socket.end(chunk.toString().includes('/health') ? 'HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n' : 'HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nresolved'));
  });
  let pool: NetworkPool | undefined;
  try {
    const dnsPort = await dns.ready;
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const binary = env === '1' ? await installMihomo(dir) : env!;
    const subscription = 'https://provider.test/feed';
    const feed = `proxies:\n  - { name: only, type: http, server: ${host}, port: ${(upstream.address() as { port: number }).port} }\n`;
    pool = new NetworkPool(dir, networkSettings({ subscriptions: [subscription], resolvers: [{ subscription: 1, suffixes: ['approved-only.test'], servers: [`udp://127.0.0.1:${dnsPort}`] }] }), new Map([['a', 'only']]), {
      launch: startMihomo(binary), fetch: async () => new Response(feed), healthUrl: 'http://local-fixture.test/health'
    });
    const port = await pool.endpoint('a');
    const text = await new Promise<string>((resolve, reject) => {
      const req = get({ host: '127.0.0.1', port, path: 'http://local-fixture.test/check', headers: { host: 'local-fixture.test' } }, res => { let body = ''; res.on('data', c => { body += c; }); res.on('end', () => resolve(body)); });
      req.setTimeout(5000, () => req.destroy(new Error('Proxy timed out')));
      req.on('error', reject);
    });
    assert.equal(text, 'resolved');
    assert(dns.queried.includes(host), 'the node host was asked of the approved resolver');
    assert(dns.queried.every(name => name === host), 'no unrelated name went to the approved resolver');
  } finally {
    await pool?.close();
    dns.socket.close();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('real Mihomo connects to no public node whose name leads to this computer, also when the name says so only later (#321)', { skip: !process.env.WAYMARK_TEST_MIHOMO, timeout: 150000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wm-mihomo-inside-')), env = process.env.WAYMARK_TEST_MIHOMO;
  // A public address of this very computer, where it has one: what goes there stays here, and to the core it is as good as any other.
  const outside = Object.values(networkInterfaces()).flat().find(item => item && !item.internal && item.family === 'IPv6' && /^[23]/.test(item.address))?.address;
  const names: Record<string, (time: number) => string> = {
    'own.example': () => '127.0.0.1', 'inside.example': () => '127.0.0.1', 'six.example': () => '::1', 'mapped.example': () => '::ffff:127.0.0.1', 'router.example': () => '192.168.1.1',
    'later.example': time => time ? '127.0.0.1' : '203.0.113.9', ...(outside ? { 'outside.example': () => outside } : {})
  };
  const dns = fixtureResolver(names), hits: Record<string, number> = {}, servers: Array<ReturnType<typeof createServer>> = [];
  const listen = async (name: string, address: string) => {
    const server = createServer((_req, res) => { res.writeHead(204).end(); });
    server.on('connection', () => { hits[name] = (hits[name] ?? 0) + 1; });
    server.on('connect', (_, socket) => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); socket.once('data', () => socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n')); });
    servers.push(server);
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, address, resolve); });
    return (server.address() as { port: number }).port;
  };
  let pool: NetworkPool | undefined, core!: Core, dnsPort = 0;
  try {
    dnsPort = await dns.ready;
    const ports = Object.fromEntries(await Promise.all(Object.keys(names).map(async name => [name, await listen(name, name === 'outside.example' ? outside! : names[name](1).includes('::1') ? '::1' : '127.0.0.1')])));
    const feed = (...hosts: string[]) => JSON.stringify({ proxies: hosts.map(server => ({ name: server.split('.')[0], type: 'http', server, port: ports[server] })) });
    const OWN = 'https://provider.test/feed', LIST = 'https://nodes.test/list', start = startMihomo(env === '1' ? await installMihomo(dir) : env!);
    // As without `network.resolvers`, but for the address of this computer's resolver.
    const launch: LaunchCore = async options => {
      const real = await start(options);
      core = { ...real, request: (path, data, ...rest) => real.request(path, data && 'payload' in data ? { payload: String(data.payload).replaceAll('"system"', `"udp://127.0.0.1:${dnsPort}"`) } : data, ...rest) };
      return core;
    };
    pool = new NetworkPool(dir, networkSettings({ subscriptions: [OWN], publicLists: [{ url: LIST }] }), new Map([['a', 'auto']]), {
      launch, fetch: async url => new Response(String(url) === OWN ? feed('own.example') : feed(...Object.keys(names).filter(name => name !== 'own.example'))), resolve: async () => [{ address: '203.0.113.1' }], healthUrl: 'http://local-fixture.test/health'
    });
    await pool.endpoint('a');
    const known = async (name: string, type: string) => { const { Answer = [] } = await (await core.request(`/dns/query?name=${name}&type=${type}`)).json() as { Answer?: Array<{ data: string }> }; return Answer.map(({ data }) => data); };
    for (let round = 0; round < 3; round++) { await pool.test(); await sleep(1100); }
    const answers = Object.fromEntries(pool.nodes().map(node => [node.name.split(' ')[0], typeof node.delay]));
    assert.equal(answers.own, 'number', 'a name of the person\'s own may lead here');
    if (outside) assert.deepEqual([answers.outside, hits['outside.example'] > 0], ['number', true], 'and one that resolves as usual is connected to');
    assert.deepEqual(Object.keys(hits).sort(), [...(outside ? ['outside.example'] : []), 'own.example'], 'nobody else reached this computer');
    assert.deepEqual([await known('router.example', 'A'), await known('inside.example', 'A'), await known('six.example', 'AAAA'), await known('mapped.example', 'AAAA')], [[], [], [], []]);
    assert.ok(dns.queried.filter(name => name === 'later.example').length > 1, 'it was looked up again, and had another answer then');
  } finally {
    await pool?.close();
    dns.socket.close();
    for (const server of servers) await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    await rm(dir, { recursive: true, force: true });
  }
});
