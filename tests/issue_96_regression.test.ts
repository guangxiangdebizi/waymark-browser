import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import tls from 'node:tls';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { resolveNonChromiumProxy } from '../src/browser/engine/NonChromiumEngines.js';
import { chromeLaunchOptions } from '../src/browser/network/ProfileTransport.js';
import { ProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { openSocks5Tunnel, Socks5Error } from '../src/browser/network/socks5Client.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_PROFILE, proxyPlan, replaceProfiles, requiresLocalBridge } from '../src/profiles.js';
import { removeDir } from './fixtures/removeDir.js';

async function listenServer(server: http.Server | https.Server | net.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return (server.address() as net.AddressInfo).port;
}

async function closeServer(server: http.Server | https.Server | net.Server): Promise<void> {
  if ('closeAllConnections' in server) server.closeAllConnections?.();
  await new Promise<void>(resolve => { server.close(() => resolve()); });
}

function createMockHttpAuthProxy(opts: {
  username: string;
  password: string;
  rewriteTarget?: (host: string, port: number) => { host: string; port: number };
  force407?: boolean;
}) {
  const expected = 'Basic ' + Buffer.from(`${opts.username}:${opts.password}`, 'utf8').toString('base64');
  const stats = { httpHits: 0, connectHits: 0, rejected407: 0, lastAuthority: '' };
  const server = http.createServer((req, res) => {
    if (opts.force407 || req.headers['proxy-authorization'] !== expected) {
      stats.rejected407++;
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="mock"', Connection: 'close' }).end();
      return;
    }
    stats.httpHits++;
    const parsed = new URL(req.url!);
    const target = opts.rewriteTarget
      ? opts.rewriteTarget(parsed.hostname, Number(parsed.port || 80))
      : { host: parsed.hostname, port: Number(parsed.port || 80) };
    const up = http.request({ host: target.host, port: target.port, method: req.method, path: parsed.pathname + parsed.search, headers: { host: parsed.host } }, upRes => {
      res.writeHead(upRes.statusCode ?? 200, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end(); });
    req.pipe(up);
  });
  server.on('connect', (req, client, head) => {
    if (opts.force407 || req.headers['proxy-authorization'] !== expected) {
      stats.rejected407++;
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock"\r\nConnection: close\r\n\r\n');
      return;
    }
    stats.connectHits++;
    stats.lastAuthority = req.url ?? '';
    const idx = (req.url ?? '').lastIndexOf(':');
    const rawHost = (req.url ?? '').slice(0, idx);
    const rawPort = Number((req.url ?? '').slice(idx + 1));
    const target = opts.rewriteTarget ? opts.rewriteTarget(rawHost, rawPort) : { host: rawHost, port: rawPort };
    const upstream = net.connect(target.port, target.host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    client.on('error', () => upstream.destroy());
  });
  return { server, stats };
}

function createMockSocks5Proxy(opts: {
  username: string;
  password: string;
  rewriteTarget?: (host: string, port: number) => { host: string; port: number };
}) {
  const stats = {
    connections: 0,
    offeredMethods: [] as number[][],
    authAccepted: 0,
    authRejected: 0,
    atypSeen: [] as number[],
    hostsSeen: [] as string[],
    portsSeen: [] as number[]
  };
  const server = net.createServer(client => {
    stats.connections++;
    let stage: 'greeting' | 'auth' | 'connect' | 'tunnel' = 'greeting';
    let buf = Buffer.alloc(0);
    let upstream: net.Socket | undefined;
    client.on('error', () => upstream?.destroy());
    client.on('data', chunk => {
      if (stage === 'tunnel') { upstream?.write(chunk); return; }
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const nmethods = buf[1];
          if (buf.length < 2 + nmethods) return;
          const methods = [...buf.subarray(2, 2 + nmethods)];
          stats.offeredMethods.push(methods);
          buf = buf.subarray(2 + nmethods);
          if (buf[0] === 0xff || !methods.includes(0x02)) { client.end(Buffer.from([0x05, 0xff])); return; }
          client.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else if (stage === 'auth') {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 3 + ulen) return;
          const plen = buf[2 + ulen];
          if (buf.length < 3 + ulen + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString('utf8');
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          if (user === opts.username && pass === opts.password) {
            stats.authAccepted++;
            client.write(Buffer.from([0x01, 0x00]));
            stage = 'connect';
          } else {
            stats.authRejected++;
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
        } else if (stage === 'connect') {
          if (buf.length < 4) return;
          const atyp = buf[3];
          let host = '';
          let headerLen = 0;
          if (atyp === 0x03) {
            if (buf.length < 5) return;
            const dlen = buf[4];
            if (buf.length < 7 + dlen) return;
            host = buf.subarray(5, 5 + dlen).toString('utf8');
            headerLen = 7 + dlen;
          } else if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            headerLen = 10;
          } else {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const port = buf.readUInt16BE(headerLen - 2);
          const leftover = buf.subarray(headerLen);
          buf = Buffer.alloc(0);
          stats.atypSeen.push(atyp);
          stats.hostsSeen.push(host);
          stats.portsSeen.push(port);
          const target = opts.rewriteTarget ? opts.rewriteTarget(host, port) : { host, port };
          stage = 'tunnel';
          upstream = net.connect(target.port, target.host, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (leftover.length) upstream!.write(leftover);
          });
          upstream.on('data', d => { if (!client.destroyed) client.write(d); });
          upstream.on('end', () => client.end());
          upstream.on('error', () => client.destroy());
          client.on('end', () => upstream?.end());
          return;
        }
      }
    });
  });
  return { server, stats };
}

async function rawHttpExchange(port: number, payload: string): Promise<{ status: number; raw: string }> {
  return await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => { sock.write(payload); });
    const chunks: Buffer[] = [];
    sock.on('data', c => chunks.push(c));
    sock.on('error', reject);
    sock.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(raw)?.[1] ?? 0);
      resolve({ status, raw });
    });
    sock.setTimeout(5000, () => { sock.destroy(new Error('rawHttpExchange timeout')); });
  });
}

test('#96-1: ProxyBridgePool forwards HTTP-auth & SOCKS5-auth upstreams, PAC rules, and hides passwords from browser argv/logs', async (t: TestContext) => {
  const secret = 'Sup3rS3cretProxyPass!';
  const fixtureHits: string[] = [];
  const fixture = http.createServer((req, res) => {
    fixtureHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('BRIDGE_OK:' + req.url);
  });
  const fixturePort = await listenServer(fixture);
  t.after(() => closeServer(fixture));

  const httpUpstream = createMockHttpAuthProxy({
    username: 'alice', password: secret,
    rewriteTarget: () => ({ host: '127.0.0.1', port: fixturePort })
  });
  const httpUpPort = await listenServer(httpUpstream.server);
  t.after(() => closeServer(httpUpstream.server));

  const socksUpstream = createMockSocks5Proxy({
    username: 'bob', password: secret,
    rewriteTarget: () => ({ host: '127.0.0.1', port: fixturePort })
  });
  const socksUpPort = await listenServer(socksUpstream.server);
  t.after(() => closeServer(socksUpstream.server));

  const pool = new ProxyBridgePool();
  t.after(() => pool.closeAll());

  // Plain HTTP & CONNECT over HTTP-auth upstream
  const httpPlan = proxyPlan({ proxy: { default: `http://alice:${encodeURIComponent(secret)}@127.0.0.1:${httpUpPort}` } }, DEFAULT_PROFILE);
  assert.equal(requiresLocalBridge(httpPlan), true);
  const httpBridgePort = await pool.ensurePort('http-prof', httpPlan);

  const r1 = await rawHttpExchange(httpBridgePort, `GET http://fixture.waymark.test:${fixturePort}/via-http HTTP/1.1\r\nHost: fixture.waymark.test:${fixturePort}\r\nConnection: close\r\n\r\n`);
  assert.equal(r1.status, 200);
  assert.match(r1.raw, /BRIDGE_OK:\/via-http/);
  assert.equal(httpUpstream.stats.httpHits, 1);

  const connectHttp = await new Promise<string>((resolve, reject) => {
    const s = net.connect(httpBridgePort, '127.0.0.1', () => {
      s.write(`CONNECT fixture.waymark.test:${fixturePort} HTTP/1.1\r\nHost: fixture.waymark.test:${fixturePort}\r\n\r\n`);
    });
    let stage = 0;
    let out = '';
    s.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (stage === 0 && text.includes('200 Connection Established')) {
        stage = 1;
        s.write(`GET /via-http-connect HTTP/1.1\r\nHost: fixture.waymark.test:${fixturePort}\r\nConnection: close\r\n\r\n`);
      } else {
        out += text;
      }
    });
    s.on('close', () => resolve(out));
    s.on('error', reject);
  });
  assert.match(connectHttp, /BRIDGE_OK:\/via-http-connect/);
  assert.equal(httpUpstream.stats.connectHits, 1);

  // Plain HTTP & CONNECT over SOCKS5-auth upstream
  const socksPlan = proxyPlan({ proxy: { default: `socks5://bob:${encodeURIComponent(secret)}@127.0.0.1:${socksUpPort}` } }, DEFAULT_PROFILE);
  assert.equal(requiresLocalBridge(socksPlan), true);
  const socksBridgePort = await pool.ensurePort('socks-prof', socksPlan);

  const r2 = await rawHttpExchange(socksBridgePort, `GET http://socks-fixture.waymark.test:${fixturePort}/via-socks HTTP/1.1\r\nHost: socks-fixture.waymark.test:${fixturePort}\r\nConnection: close\r\n\r\n`);
  assert.equal(r2.status, 200);
  assert.match(r2.raw, /BRIDGE_OK:\/via-socks/);
  assert.equal(socksUpstream.stats.authAccepted, 1);

  // PAC routing: rule -> SOCKS5 auth, direct rule -> direct fixture
  const pacPlan = proxyPlan({
    proxy: {
      default: 'direct',
      rules: [{ match: ['*.proxied.test'], server: `socks5://bob:${encodeURIComponent(secret)}@127.0.0.1:${socksUpPort}` }]
    }
  }, DEFAULT_PROFILE);
  assert.equal(requiresLocalBridge(pacPlan), true);
  const pacBridgePort = await pool.ensurePort('pac-prof', pacPlan);
  const pacProxied = await rawHttpExchange(pacBridgePort, `GET http://a.proxied.test:${fixturePort}/pac-socks HTTP/1.1\r\nHost: a.proxied.test:${fixturePort}\r\nConnection: close\r\n\r\n`);
  assert.equal(pacProxied.status, 200);
  assert.match(pacProxied.raw, /BRIDGE_OK:\/pac-socks/);
  assert.equal(socksUpstream.stats.authAccepted, 2);
  const pacDirect = await rawHttpExchange(pacBridgePort, `GET http://127.0.0.1:${fixturePort}/pac-direct HTTP/1.1\r\nHost: 127.0.0.1:${fixturePort}\r\nConnection: close\r\n\r\n`);
  assert.equal(pacDirect.status, 200);
  assert.match(pacDirect.raw, /BRIDGE_OK:\/pac-direct/);
  assert.equal(socksUpstream.stats.authAccepted, 2);

  // Verify chromeLaunchOptions & resolveNonChromiumProxy never expose password in argv
  const cfg = loadConfig('desktop', { quiet: true });
  replaceProfiles(cfg, {
    authhttp: { proxy: `http://alice:${encodeURIComponent(secret)}@127.0.0.1:${httpUpPort}` },
    authsocks: { proxy: `socks5://bob:${encodeURIComponent(secret)}@127.0.0.1:${socksUpPort}` }
  });
  const launchHttp = await chromeLaunchOptions(cfg, 'authhttp', undefined, async () => 0, (p, pl) => pool.ensurePort(p, pl));
  const launchSocks = await chromeLaunchOptions(cfg, 'authsocks', undefined, async () => 0, (p, pl) => pool.ensurePort(p, pl));
  for (const opts of [launchHttp, launchSocks]) {
    const joined = opts.args.join(' ');
    assert.match(joined, /--proxy-server=http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(joined.includes(secret), false, 'browser argv must never contain proxy password');
    assert.equal(joined.includes('alice'), false);
    assert.equal(joined.includes('bob'), false);
  }
  const geckoProxy = await resolveNonChromiumProxy(cfg, 'authsocks', 'firefox', {
    managedProxyPort: async () => 0,
    ensureBridgePort: (p, pl) => pool.ensurePort(p, pl)
  });
  assert.match(geckoProxy?.server ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((geckoProxy?.server ?? '').includes(secret), false);

  // Gecko PAC fail-closed without bridge callback
  const pacCfg = {
    ...loadConfig('desktop', { quiet: true }),
    proxy: { default: 'direct', rules: [{ match: ['*.example.test'], server: `http://127.0.0.1:${httpUpPort}` }] }
  };
  await assert.rejects(
    resolveNonChromiumProxy(pacCfg, DEFAULT_PROFILE, 'firefox', { managedProxyPort: async () => 0 }),
    /requires a local proxy bridge/
  );

  // Real browser smoke check (Chrome/Edge/Chromium) if installed on this machine
  const browserKind = (['chrome', 'edge', 'chromium'] as const).find(k => Boolean(findEngineExecutable(k)));
  if (browserKind) {
    const dir = mkdtempSync(join(tmpdir(), 'wm-96-browser-'));
    const liveCfg = loadConfig('desktop', { quiet: true });
    liveCfg.browser.userDataDir = join(dir, 'user');
    liveCfg.browser.headless = true;
    liveCfg.network = { ...(liveCfg.network ?? {}), checkEgress: false };
    replaceProfiles(liveCfg, {
      proxied: { engine: browserKind, persona: 'off', proxy: `socks5://bob:${encodeURIComponent(secret)}@127.0.0.1:${socksUpPort}` },
      proxiedhttp: { engine: browserKind, persona: 'off', proxy: `http://alice:${encodeURIComponent(secret)}@127.0.0.1:${httpUpPort}` }
    });
    const logs: string[] = [];
    const extPool = new ExternalEnginePool(liveCfg, async () => 0, detail => logs.push(JSON.stringify(detail)));
    t.after(async () => {
      await extPool.closeAll().catch(() => undefined);
      removeDir(dir);
    });
    const page = await extPool.openPage('proxied', browserKind, () => {});
    const beforeSocks = socksUpstream.stats.authAccepted;
    await page.goto(`http://live-browser.waymark.test:${fixturePort}/from-real-browser-socks`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    assert.match((await page.textContent('body')) ?? '', /BRIDGE_OK:\/from-real-browser-socks/);
    assert.ok(socksUpstream.stats.authAccepted > beforeSocks, 'real browser must traverse SOCKS5-auth upstream');
    await extPool.closeProfile('proxied');

    const httpPage = await extPool.openPage('proxiedhttp', browserKind, () => {});
    const beforeHttp = httpUpstream.stats.httpHits;
    await httpPage.goto(`http://live-browser.waymark.test:${fixturePort}/from-real-browser-http`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    assert.match((await httpPage.textContent('body')) ?? '', /BRIDGE_OK:\/from-real-browser-http/);
    assert.ok(httpUpstream.stats.httpHits > beforeHttp, 'real browser must traverse HTTP-auth upstream');
    assert.equal(logs.join('\n').includes(secret), false, 'launch logs must never contain password');
  }

  // Hot plan update switches upstream on the same profile port
  const hotPort1 = await pool.ensurePort('hot-swap', httpPlan);
  const hotPort2 = await pool.ensurePort('hot-swap', socksPlan);
  assert.equal(hotPort1, hotPort2);
  const beforeHot = socksUpstream.stats.authAccepted;
  const hotRes = await rawHttpExchange(hotPort2, `GET http://hot.waymark.test:${fixturePort}/after-swap HTTP/1.1\r\nHost: hot.waymark.test:${fixturePort}\r\nConnection: close\r\n\r\n`);
  assert.equal(hotRes.status, 200);
  assert.ok(socksUpstream.stats.authAccepted > beforeHot);
});

test('#96-2: ProxyBridge fails closed (407/502) on upstream auth failure or outage with zero direct fallback', async (t: TestContext) => {
  let directHits = 0;
  const directProbe = http.createServer((_req, res) => {
    directHits++;
    res.writeHead(200).end('DIRECT_LEAK');
  });
  const probePort = await listenServer(directProbe);
  t.after(() => closeServer(directProbe));

  const auth407 = createMockHttpAuthProxy({ username: 'good', password: 'pw', force407: true });
  const auth407Port = await listenServer(auth407.server);
  t.after(() => closeServer(auth407.server));

  const socksReject = createMockSocks5Proxy({ username: 'good', password: 'pw' });
  const socksRejectPort = await listenServer(socksReject.server);
  t.after(() => closeServer(socksReject.server));

  // Closed port simulating stopped upstream
  const dead = net.createServer();
  const deadPort = await listenServer(dead);
  await closeServer(dead);

  const pool = new ProxyBridgePool({ connectTimeoutMs: 2000, maxActiveConnections: () => 8 });
  t.after(() => pool.closeAll());

  // 1. Upstream HTTP returns 407
  const b407 = await pool.ensurePort('p407', proxyPlan({ proxy: { default: `http://good:wrong@127.0.0.1:${auth407Port}` } }, DEFAULT_PROFILE));
  const res407Http = await rawHttpExchange(b407, `GET http://127.0.0.1:${probePort}/a HTTP/1.1\r\nHost: 127.0.0.1:${probePort}\r\nConnection: close\r\n\r\n`);
  assert.equal(res407Http.status, 407);
  const res407Connect = await rawHttpExchange(b407, `CONNECT 127.0.0.1:${probePort} HTTP/1.1\r\nHost: 127.0.0.1:${probePort}\r\n\r\n`);
  assert.equal(res407Connect.status, 407);

  // 2. Upstream SOCKS5 rejects credentials
  const bSocks407 = await pool.ensurePort('psocks407', proxyPlan({ proxy: { default: `socks5://good:wrong@127.0.0.1:${socksRejectPort}` } }, DEFAULT_PROFILE));
  const resSocks407 = await rawHttpExchange(bSocks407, `CONNECT 127.0.0.1:${probePort} HTTP/1.1\r\nHost: 127.0.0.1:${probePort}\r\n\r\n`);
  assert.equal(resSocks407.status, 407);
  assert.equal(socksReject.stats.authRejected, 1);

  // 3. Upstream stopped / unreachable -> 502
  const bDeadHttp = await pool.ensurePort('pdead-http', proxyPlan({ proxy: { default: `http://u:p@127.0.0.1:${deadPort}` } }, DEFAULT_PROFILE));
  const resDead1 = await rawHttpExchange(bDeadHttp, `GET http://127.0.0.1:${probePort}/b HTTP/1.1\r\nHost: 127.0.0.1:${probePort}\r\nConnection: close\r\n\r\n`);
  assert.equal(resDead1.status, 502);
  const resDead2 = await rawHttpExchange(bDeadHttp, `CONNECT 127.0.0.1:${probePort} HTTP/1.1\r\nHost: 127.0.0.1:${probePort}\r\n\r\n`);
  assert.equal(resDead2.status, 502);

  const bDeadSocks = await pool.ensurePort('pdead-socks', proxyPlan({ proxy: { default: `socks5://u:p@127.0.0.1:${deadPort}` } }, DEFAULT_PROFILE));
  const resDead3 = await rawHttpExchange(bDeadSocks, `CONNECT 127.0.0.1:${probePort} HTTP/1.1\r\nHost: 127.0.0.1:${probePort}\r\n\r\n`);
  assert.equal(resDead3.status, 502);

  assert.equal(directHits, 0, 'fail-closed: direct probe server must receive zero requests');

  // 4. Global connection cap enforces 503 when saturated and recovers when closed
  const holdServer = net.createServer();
  const holdPort = await listenServer(holdServer);
  t.after(() => closeServer(holdServer));
  const capProxy = createMockHttpAuthProxy({ username: 'u', password: 'p', rewriteTarget: () => ({ host: '127.0.0.1', port: holdPort }) });
  const capUpPort = await listenServer(capProxy.server);
  t.after(() => closeServer(capProxy.server));
  const capped = new ProxyBridgePool({ maxActiveConnections: () => 1, connectTimeoutMs: 2000 });
  t.after(() => capped.closeAll());
  const capPort = await capped.ensurePort('cap', proxyPlan({ proxy: { default: `http://u:p@127.0.0.1:${capUpPort}` } }, DEFAULT_PROFILE));
  const held = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect(capPort, '127.0.0.1', () => s.write('CONNECT held.invalid:443 HTTP/1.1\r\nHost: held.invalid:443\r\n\r\n'));
    s.once('data', d => d.toString().includes('200') ? resolve(s) : reject(new Error(d.toString())));
    s.once('error', reject);
  });
  assert.equal(capped.getActiveConnections(), 1);
  const overflow = await rawHttpExchange(capPort, 'CONNECT over.invalid:443 HTTP/1.1\r\nHost: over.invalid:443\r\n\r\n');
  assert.equal(overflow.status, 503);
  held.destroy();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(capped.getActiveConnections(), 0);
});

test('#96-3: SOCKS5 uses ATYP=0x03 remote DNS & strict 0x02-only auth; invalid ports & duplicate headers never crash', async (t: TestContext) => {
  const echo = net.createServer(sock => {
    sock.on('data', d => { sock.end(Buffer.concat([Buffer.from('ECHO:'), d])); });
  });
  const echoPort = await listenServer(echo);
  t.after(() => closeServer(echo));

  const socks = createMockSocks5Proxy({
    username: 'u1', password: 'p1',
    rewriteTarget: () => ({ host: '127.0.0.1', port: echoPort })
  });
  const socksPort = await listenServer(socks.server);
  t.after(() => closeServer(socks.server));

  // Direct socks5Client check: non-existent hostname proves zero local DNS lookup
  const tun = await openSocks5Tunnel({ host: '127.0.0.1', port: socksPort, username: 'u1', password: 'p1' }, 'nonexistent-remote-dns.invalid', 443, 5000);
  const echoed = await new Promise<string>((resolve, reject) => {
    const parts: Buffer[] = [];
    tun.on('data', c => parts.push(c));
    tun.on('error', reject);
    tun.on('close', () => resolve(Buffer.concat(parts).toString('utf8')));
    tun.write('PING');
  });
  assert.equal(echoed, 'ECHO:PING');
  assert.deepEqual(socks.stats.offeredMethods[0], [0x02], 'credentialed SOCKS5 must offer ONLY 0x02 (never 0x00)');
  assert.equal(socks.stats.atypSeen[0], 0x03, 'SOCKS5 must send ATYP=0x03 DOMAINNAME for remote DNS');
  assert.equal(socks.stats.hostsSeen[0], 'nonexistent-remote-dns.invalid');
  assert.equal(socks.stats.portsSeen[0], 443);

  // Port validation in socks5Client
  await assert.rejects(openSocks5Tunnel({ host: '127.0.0.1', port: socksPort, username: 'u1', password: 'p1' }, 'a.invalid', 0), Socks5Error);
  await assert.rejects(openSocks5Tunnel({ host: '127.0.0.1', port: socksPort, username: 'u1', password: 'p1' }, 'a.invalid', 70000), Socks5Error);

  // Malformed ports & duplicate headers on ProxyBridge never crash
  const pool = new ProxyBridgePool();
  t.after(() => pool.closeAll());
  const bridgePort = await pool.ensurePort('hardening', proxyPlan({ proxy: { default: `socks5://u1:p1@127.0.0.1:${socksPort}` } }, DEFAULT_PROFILE));
  for (const malformed of [
    'CONNECT example.invalid:0 HTTP/1.1\r\nHost: example.invalid:0\r\n\r\n',
    'CONNECT example.invalid:70000 HTTP/1.1\r\nHost: example.invalid:70000\r\n\r\n',
    'GET http://example.invalid:0/ HTTP/1.1\r\nHost: example.invalid:0\r\nConnection: close\r\n\r\n',
    'GET http://example.invalid:70000/ HTTP/1.1\r\nHost: example.invalid:70000\r\nConnection: close\r\n\r\n',
    'CONNECT example.invalid:443 HTTP/1.1\r\nHost: a.invalid:443\r\nHost: b.invalid:443\r\n\r\n',
    'GET http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\nContent-Length: 5\r\nContent-Length: 10\r\nConnection: close\r\n\r\n',
    'POST http://example.invalid/ HTTP/1.1\r\nHost: example.invalid\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n'
  ]) {
    const res = await rawHttpExchange(bridgePort, malformed);
    assert.equal(res.status, 400, `Expected 400 for malformed request: ${malformed.split('\r\n')[0]}`);
  }
  assert.equal(pool.getActiveConnections(), 0, 'no connection slot leak after malformed requests');
  // Bridge stays alive and serves valid requests afterwards
  const ok = await rawHttpExchange(bridgePort, 'CONNECT alive.invalid:443 HTTP/1.1\r\nHost: alive.invalid:443\r\n\r\nPING');
  assert.equal(ok.status, 200);
  assert.match(ok.raw, /ECHO:PING/);
});
