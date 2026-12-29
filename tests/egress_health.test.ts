import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { EgressHealthLedger, egressKeyFor } from '../src/browser/network/EgressHealthLedger.js';
import { EgressNavigation } from '../src/browser/network/egressNavigation.js';
import { classifyNavigationFailure } from '../src/browser/network/navError.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_EGRESS_HEALTH, egressHealthSettings, networkSettings } from '../src/core/networkSettings.js';
import { WaymarkError } from '../src/errors.js';
import { ProfileConfigError, profileSettings } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { waitFor } from './fixtures/poolLab.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #9: typed navigation failures, the per-egress health ledger and its half-open circuit breaker.

test('navigation failures are typed from protocol codes and HTTP status alone', () => {
  const cases: Array<[unknown, Parameters<typeof classifyNavigationFailure>[1], string, boolean, boolean]> = [
    [new Error('page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://a.test/'), { viaProxy: true }, 'proxy', true, true],
    [new Error('net::ERR_PROXY_AUTH_UNSUPPORTED'), { viaProxy: true }, 'proxy', false, true],
    [new Error('net::ERR_TUNNEL_CONNECTION_FAILED'), {}, 'proxy', true, true],
    [new Error('net::ERR_EMPTY_RESPONSE'), { viaProxy: true, committed: false }, 'proxy', true, true],
    [new Error('net::ERR_CONNECTION_RESET'), { viaProxy: true, committed: false }, 'proxy', true, true],
    [new Error('net::ERR_CONNECTION_ABORTED'), { viaProxy: true, committed: false }, 'proxy', true, true],
    [new Error('net::ERR_CONNECTION_ABORTED'), { viaProxy: false, committed: false }, 'connect', true, true],
    [new Error('net::ERR_CONNECTION_ABORTED'), { viaProxy: true, committed: true }, 'page', false, false],
    [new Error('net::ERR_ABORTED'), { viaProxy: true, committed: false }, 'page', false, false],
    [new Error('net::ERR_CERT_AUTHORITY_INVALID'), {}, 'tls', true, true],
    [new Error('net::ERR_SSL_PROTOCOL_ERROR'), { viaProxy: true }, 'tls', true, true],
    [new Error('net::ERR_NAME_NOT_RESOLVED'), {}, 'dns', true, false],
    [new Error('net::ERR_NAME_NOT_RESOLVED'), { viaProxy: true }, 'dns', true, true],
    [new Error('net::ERR_CONNECTION_REFUSED'), {}, 'connect', true, true],
    [new Error('net::ERR_INTERNET_DISCONNECTED'), {}, 'connect', true, true],
    [Object.assign(new Error('page.goto: Timeout 30000ms exceeded.'), { name: 'TimeoutError' }), { committed: false, viaProxy: true }, 'proxy', true, true],
    [Object.assign(new Error('page.goto: Timeout 30000ms exceeded.'), { name: 'TimeoutError' }), { committed: false }, 'connect', true, true],
    [Object.assign(new Error('page.goto: Timeout 30000ms exceeded.'), { name: 'TimeoutError' }), { committed: true, viaProxy: true }, 'page', true, false],
    [new Error('net::ERR_ABORTED'), { committed: true }, 'page', false, false],
    [new Error('NS_ERROR_PROXY_CONNECTION_REFUSED'), { viaProxy: true }, 'proxy', true, true],
    [new Error('NS_ERROR_UNKNOWN_HOST'), {}, 'dns', true, false]
  ];
  for (const [error, ctx, layer, retryable, suspect] of cases) {
    const typed = classifyNavigationFailure(error, ctx);
    assert.deepEqual([typed.layer, typed.retryable, typed.egressSuspect], [layer, retryable, suspect], `${String(error)} ${JSON.stringify(ctx)}`);
  }
  assert.deepEqual(classifyNavigationFailure(undefined, { httpStatus: 407 }), { layer: 'proxy', netError: 'HTTP_407', httpStatus: 407, retryable: false, egressSuspect: true });
  assert.deepEqual(classifyNavigationFailure(undefined, { httpStatus: 404, committed: true }), { layer: 'http', netError: 'HTTP_404', httpStatus: 404, retryable: false, egressSuspect: false });
  assert.deepEqual(classifyNavigationFailure(undefined, { httpStatus: 503, committed: true }), { layer: 'http', netError: 'HTTP_503', httpStatus: 503, retryable: true, egressSuspect: false });
  assert.equal(classifyNavigationFailure(undefined, { httpStatus: 429 }).retryable, true);
});

test('egress keys come from the configured route, never with credentials', () => {
  const config = { profiles: { a: { proxy: 'http://user:secret@10.0.0.2:8080' }, p: { proxy: 'pool:auto' } }, proxy: { default: 'direct', rules: [{ match: '*.corp.test', server: 'socks5://10.0.0.3:1080' }] } };
  assert.equal(egressKeyFor(config, 'a', 'https://x.test/'), 'http://10.0.0.2:8080');
  assert.equal(egressKeyFor(config, 'p', 'https://x.test/', 'node-abc'), 'pool:node-abc');
  assert.equal(egressKeyFor(config, 'p', 'https://x.test/'), 'pool:auto');
  assert.equal(egressKeyFor(config, 'default', 'https://intra.corp.test/'), 'socks5://10.0.0.3:1080');
  assert.equal(egressKeyFor(config, 'default', 'https://x.test/'), 'direct');
  assert.equal(egressKeyFor({ profiles: {}, proxy: {} }, 'default', 'https://x.test/'), 'system');
  assert.equal(egressKeyFor(config, 'a', 'http://127.0.0.1:9590/'), 'loopback');
});

test('of the exits rented at one gateway only the one that fails is shut, and its login is not to be read anywhere', () => {
  const at = (login: string) => ({ proxy: `http://${login}@gate.example:7777` }), url = 'https://x.test/';
  const config = { profiles: { a: at('user-session-1:hunter2'), twin: at('user-session-1:hunter2'), b: at('user-session-2:hunter2'), c: at('user:hunter2-session-3') } };
  const { ledger, ...navigation } = (made => ({ ledger: made.ledger, key: (profile: string) => made.identity(profile, url)!.key, open: (profile: string) => made.assert(profile, url) }))(new EgressNavigation({ config, poolNode: () => undefined } as never, {} as never));
  const failure = classifyNavigationFailure(new Error('net::ERR_TUNNEL_CONNECTION_FAILED'), { viaProxy: true });
  for (let i = 0; i < 3; i++) ledger.recordNavigation('a', navigation.key('a'), { ok: false, failure });
  for (const profile of ['a', 'twin']) assert.throws(() => navigation.open(profile), { code: 'EGRESS_DEGRADED' }, profile);
  for (const profile of ['b', 'c']) assert.doesNotThrow(() => navigation.open(profile), profile);
  assert.match(navigation.key('a'), /^http:\/\/gate\.example:7777#[0-9a-f]{8}$/);
  ledger.close();
});

test('an account behind a SOCKS5 proxy with a password is let in again when the proxy is back', async t => {
  const proxy = createTcpServer(socket => {
    let step = 0;
    socket.on('error', () => undefined).on('data', data => {
      // Only with a password: RFC 1929.
      if (step === 0 && !data.subarray(2).includes(2)) { socket.end(Buffer.from([5, 0xff])); return; }
      socket.write(Buffer.from([[5, 2], [1, 0], [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]][step++] ?? []));
    });
  });
  const port = await listen(proxy), url = 'https://x.test/';
  t.after(() => proxy.close());
  const config = { profiles: { a: { proxy: `socks5://user:secret@127.0.0.1:${port}` } }, network: { ...networkSettings({}), egressHealth: egressHealthSettings({ cooldownMs: 1000, probeIntervalMs: 50 }) } };
  const navigation = new EgressNavigation({ config, poolNode: () => undefined, sessionFetch: () => undefined } as never, {} as never), { key } = navigation.identity('a', url)!;
  t.after(() => navigation.close());
  navigation.assert('a', url);
  const failure = classifyNavigationFailure(new Error('net::ERR_PROXY_CONNECTION_FAILED'), { viaProxy: true });
  for (let i = 0; i < 3; i++) navigation.ledger.recordNavigation('a', key, { ok: false, failure, site: url });
  assert.throws(() => navigation.assert('a', url), { code: 'EGRESS_DEGRADED' });
  await waitFor(() => navigation.ledger.state(key) === 'closed', 'a probe gets through and opens the way');
  assert.doesNotThrow(() => navigation.assert('a', url));
});

test('where no probe gets through a page tries again after a while, and what it finds counts', async () => {
  let now = 1_000_000;
  const failure = classifyNavigationFailure(new Error('net::ERR_CONNECTION_RESET'), { viaProxy: true });
  const server = { kind: 'proxy' as const, scheme: 'http' as const, host: '10.0.0.9', port: 3128 }, key = 'http://10.0.0.9:3128';
  const ledger = new EgressHealthLedger({ ...DEFAULT_EGRESS_HEALTH, cooldownMs: 1000, probeIntervalMs: 3_600_000 }, {
    now: () => now, probeTarget: async () => [{ url: 'https://x.test/', timeoutMs: 1 }], probe: async () => ({ ok: false, detail: 'too slow for a probe, not for a page', ms: 1 })
  });
  ledger.noteEgress('shop', { key, viaProxy: true, server });
  const refused = () => { try { ledger.assertHealthy('shop', key); return false; } catch { return true; } };
  const wait = async () => { let ms = 0; for (; refused() && ms < 60_000; ms += 500, now += 500) await ledger.probeNow(key); return ms; };
  for (let i = 0; i < 3; i++) ledger.recordNavigation('shop', key, { ok: false, failure });
  for (let turn = 0; turn < 2; turn++) {
    const ms = await wait();
    assert.ok(ms > 1000 && ms <= 5000, `refused for ${ms} ms`);
    ledger.recordNavigation('shop', key, { ok: false, failure });
  }
  await wait();
  ledger.recordNavigation('shop', key, { ok: true, commitMs: 8000 });
  assert.equal(ledger.state(key), 'closed');
  ledger.close();
});

test('settings: egressHealth defaults, validation, and the anonymous-only rotation invariant', () => {
  assert.deepEqual(egressHealthSettings(undefined), { ...DEFAULT_EGRESS_HEALTH });
  assert.deepEqual(DEFAULT_EGRESS_HEALTH, { enabled: true, windowSize: 50, minSamples: 5, consecutiveFailuresToTrip: 3, failureRateThreshold: 0.75, cooldownMs: 15000, probeIntervalMs: 5000, probeTimeoutMs: 4000 });
  assert.equal(networkSettings({ egressHealth: { probeIntervalMs: 150 } }).egressHealth?.probeIntervalMs, 150);
  assert.equal(networkSettings({}).egressHealth, undefined, 'left out, the defaults apply at runtime');
  assert.throws(() => egressHealthSettings({ failureRateThreshold: 2 }), /failureRateThreshold/);
  assert.throws(() => egressHealthSettings({ probeUrl: 'ftp://x' }), /probeUrl/);
  assert.throws(() => profileSettings({ profiles: { shop: { rotateEgressOnDegraded: true } } }), (error: unknown) =>
    error instanceof ProfileConfigError && /rotateEgressOnDegraded is only allowed for anonymous profiles \(cookies\.anonymous: true\); Waymark never silently re-routes a logged-in identity/.test(error.message));
  assert.throws(() => profileSettings({ profiles: { shop: { rotateEgressOnDegraded: true, cookies: { anonymous: false } } } }), ProfileConfigError);
  assert.doesNotThrow(() => profileSettings({ profiles: { crawl: { rotateEgressOnDegraded: true, cookies: { anonymous: true }, proxy: 'pool:auto' } } }));
});

test('ledger: site HTTP errors never trip; failure rate trips; trial after cooldown; rotation only where allowed', async () => {
  let now = 1_000_000;
  const events: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const rotated: string[] = [];
  const ledger = new EgressHealthLedger({ ...DEFAULT_EGRESS_HEALTH, cooldownMs: 1000, probeIntervalMs: 3_600_000 }, {
    now: () => now, audit: { record: event => { events.push(event); } },
    rotate: async profile => { rotated.push(profile); return true; }, rotationAllowed: profile => profile === 'anon'
  });
  const proxied = { key: 'http://10.0.0.9:3128', viaProxy: true, server: { kind: 'proxy' as const, scheme: 'http' as const, host: '10.0.0.9', port: 3128 } };
  ledger.noteEgress('anon', proxied);
  ledger.noteEgress('shop', proxied);
  for (let i = 0; i < 20; i++) ledger.recordNavigation('shop', proxied.key, { ok: false, failure: classifyNavigationFailure(undefined, { httpStatus: i % 2 ? 404 : 503, committed: true }) });
  assert.equal(ledger.state(proxied.key), 'closed');
  assert.equal(ledger.egressSummary(proxied.key).consecutiveEgressFailures, 0);
  // Failure rate: alternate egress failures with page timeouts (which reset the streak but are not egress failures).
  const dropped = classifyNavigationFailure(new Error('net::ERR_CONNECTION_RESET'), { viaProxy: true });
  const slowPage = classifyNavigationFailure(Object.assign(new Error('Timeout'), { name: 'TimeoutError' }), { committed: true, viaProxy: true });
  const rateLedger = new EgressHealthLedger({ ...DEFAULT_EGRESS_HEALTH, windowSize: 4, minSamples: 4, failureRateThreshold: 0.75, probeIntervalMs: 3_600_000 }, { now: () => now });
  for (const failure of [dropped, slowPage, dropped]) rateLedger.recordNavigation('x', proxied.key, { ok: false, failure });
  assert.equal(rateLedger.state(proxied.key), 'closed', 'fewer than minSamples navigations never trip on rate');
  rateLedger.recordNavigation('x', proxied.key, { ok: false, failure: dropped });
  assert.equal(rateLedger.egressSummary(proxied.key).consecutiveEgressFailures, 2, 'the streak alone (2 < 3) would not trip');
  assert.equal(rateLedger.state(proxied.key), 'open', 'an egress failure rate of 3/4 >= 0.75 over minSamples trips');
  rateLedger.close();
  // Consecutive trip, fail fast, then (no probe target) one trial navigation after the cooldown.
  for (let i = 0; i < 3; i++) ledger.recordNavigation('anon', proxied.key, { ok: false, failure: dropped });
  assert.equal(ledger.state(proxied.key), 'open');
  assert.deepEqual(events.filter(e => e.action === 'egress.circuit_open').length, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(rotated, ['anon'], 'only the anonymous profile is rotated');
  const failFast = (() => { try { ledger.assertHealthy('shop', proxied.key); } catch (error) { return error; } })();
  assert.ok(failFast instanceof WaymarkError && failFast.code === 'EGRESS_DEGRADED' && Number(failFast.data.retryAfter) > 0);
  now += 1001;
  assert.doesNotThrow(() => ledger.assertHealthy('shop', proxied.key), 'the cooldown is over: one trial goes through');
  assert.equal(ledger.state(proxied.key), 'half_open');
  assert.throws(() => ledger.assertHealthy('anon', proxied.key), { code: 'EGRESS_DEGRADED' }, 'only one trial at a time');
  ledger.recordNavigation('shop', proxied.key, { ok: true, commitMs: 120 });
  assert.equal(ledger.state(proxied.key), 'closed');
  assert.ok(events.some(e => e.action === 'egress.circuit_closed' && e.detail.via === 'trial'));
  // Direct connections are reported, never broken: one dead site must not block every site.
  for (let i = 0; i < 10; i++) ledger.recordNavigation('shop', 'direct', { ok: false, failure: classifyNavigationFailure(new Error('net::ERR_CONNECTION_REFUSED')) });
  assert.equal(ledger.state('direct'), 'closed');
  assert.equal(ledger.egressSummary('direct').consecutiveEgressFailures, 10);
  ledger.close();
});

function listen(server: Server | TcpServer): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
}

test('a real proxy that drops connections trips the breaker, fails fast, auto-closes on probe; 404/503 never trip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-egress-'));
  const site = createServer((req, res) => {
    const status = req.url?.startsWith('/missing') ? 404 : req.url?.startsWith('/down') ? 503 : 200;
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${status}</title><p>status ${status} for ${req.url}</p>`);
  });
  let mode: 'drop' | 'forward' = 'drop';
  const proxy = createServer((req, res) => {
    if (mode === 'drop') { req.socket.destroy(); return; }
    const target = new URL(req.url ?? '/', 'http://unused.invalid');
    const upstream = request({ host: '127.0.0.1', port: sitePort, path: target.pathname + target.search, method: req.method, headers: { ...req.headers, host: target.host } }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.on('connection', socket => { if (mode === 'drop') socket.destroy(); });
  proxy.on('connect', (_req, socket) => socket.destroy());
  const sitePort = await listen(site);
  const proxyPort = await listen(proxy);
  const base = loadConfig('server', { quiet: true });
  const config = { ...base, browser: { ...base.browser, ambientMouse: { ...base.browser.ambientMouse, enabled: false } }, audit: { ...base.audit }, challenge: { ...base.challenge, ocrPrewarm: 'off' } } as AppConfig;
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), settleMs: 20, restoreWorkspace: false, showAgentPointer: false });
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  config.profiles = { fleet: { proxy: `http://127.0.0.1:${proxyPort}` } };
  config.proxy = { default: 'direct' };
  config.network = { ...networkSettings({}), checkEgress: false, egressHealth: egressHealthSettings({ probeIntervalMs: 150, cooldownMs: 60000, probeTimeoutMs: 1000 }) };
  const audit = new AuditLog(config.audit.directory);
  const runtime = new BrowserRuntime(config, audit, await createCapabilities(config));
  const egress = `http://127.0.0.1:${proxyPort}`;
  const url = (path: string) => `http://wave1.test${path}`;
  try {
    let page: number | undefined;
    for (let i = 0; i < 3; i++) {
      const failure = await runtime.navigateAction(page, 'url', url(`/article?try=${i}`), page === undefined ? { profile: 'fleet', newTab: true } : { profile: 'fleet' }).then(() => assert.fail('the proxy is dropping connections'), (error: unknown) => error as WaymarkError);
      assert.ok(failure instanceof WaymarkError, String(failure));
      assert.ok(['NAVIGATION_FAILED', 'TIMEOUT'].includes(failure.code), failure.code);
      assert.ok(['proxy', 'tls'].includes(String(failure.data.layer)), JSON.stringify(failure.data));
      assert.equal(failure.data.egressSuspect, true);
      page ??= Number(failure.data.page);
    }
    assert.equal(runtime.egressHealth.state(egress), 'open');
    const started = performance.now();
    const fast = await runtime.navigateAction(page, 'url', url('/article?try=4'), { profile: 'fleet' }).then(() => assert.fail('fail fast'), (error: unknown) => error as WaymarkError);
    const elapsed = performance.now() - started;
    assert.equal(fast.code, 'EGRESS_DEGRADED');
    assert.ok(Number(fast.data.retryAfter) > 0, JSON.stringify(fast.data));
    assert.ok(elapsed < 50, `failed fast in ${elapsed.toFixed(1)} ms`);
    const tabsBefore = runtime.pageCount();
    await assert.rejects(runtime.tabs('new', undefined, url('/article?tab'), { profile: 'fleet' }), { code: 'EGRESS_DEGRADED' });
    assert.equal(runtime.pageCount(), tabsBefore, 'no orphan tab for a fail-fast open');

    mode = 'forward';
    const deadline = Date.now() + 3000;
    while (runtime.egressHealth.state(egress) !== 'closed' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(runtime.egressHealth.state(egress), 'closed', 'a probe through the healed proxy closes the circuit');
    assert.ok(audit.list(200).some(event => event.action === 'egress.circuit_closed' && (event.detail as { via?: string }).via === 'probe'));
    const healed = await runtime.navigateAction(page, 'url', url('/article?healed'), { profile: 'fleet' }) as { title: string };
    assert.equal(healed.title, '200');

    for (let i = 0; i < 10; i++) {
      const result = await runtime.navigateAction(page, 'url', url(i % 2 ? `/missing/${i}` : `/down/${i}`), { profile: 'fleet' }) as { title: string };
      assert.equal(result.title, i % 2 ? '404' : '503');
    }
    assert.equal(runtime.egressHealth.state(egress), 'closed');
    assert.equal(runtime.egressHealth.egressSummary(egress).consecutiveEgressFailures, 0);

    // The health view agrees with the ledger of `navigate` steps.
    const [health] = await runtime.profilesHealth('fleet');
    const steps = audit.list(500).filter(event => event.action === 'navigate' && event.profile === 'fleet' && (event.status === 'success' || event.status === 'failure'));
    const layerOf = (event: (typeof steps)[number]) => {
      const detail = (event.detail ?? {}) as { layer?: string; httpStatus?: number };
      return event.status === 'failure' ? detail.layer : detail.httpStatus && detail.httpStatus >= 400 ? 'http' : undefined;
    };
    const expected = { proxy: 0, tls: 0, dns: 0, connect: 0, http: 0, page: 0 } as Record<string, number>;
    for (const step of steps) { const layer = layerOf(step); if (layer) expected[layer]++; }
    assert.equal(health.samples, steps.length);
    assert.deepEqual(health.byLayer, expected);
    assert.equal(health.successRate, Math.round(steps.filter(step => !layerOf(step)).length / steps.length * 1000) / 1000);
    assert.equal(health.byLayer.http, 10);
    assert.ok(health.egress.some(item => item.egress === egress && item.trips === 1));
    assert.ok(typeof health.p50CommitMs === 'number' && typeof health.p90CommitMs === 'number');
  } finally {
    await runtime.close();
    proxy.closeAllConnections();
    site.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await new Promise(resolve => site.close(resolve));
    removeDir(dir);
  }
});
