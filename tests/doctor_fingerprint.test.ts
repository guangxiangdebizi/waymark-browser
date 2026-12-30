import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { chromium } from 'playwright-core';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { startStealthCdpProxy } from '../src/browser/engine/StealthCdpProxy.js';
import { LIVE_PROBE_HINT, runFpAgentBenchmark } from '../src/browser/persona/FpAgentHarness.js';
import { probePage, runLiveFingerprintProbe } from '../src/browser/persona/liveProbe.js';
import { withChromeVersion } from '../src/browser/persona/engineUa.js';
import { loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { startProbeFixture } from '../src/browser/persona/probeFixture.js';
import { attachHealthApi } from '../src/http/healthApi.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const configAt = (root: string, extra: Record<string, unknown> = {}) =>
  ({ settingsFile: join(root, 'settings.json'), browser: { userDataDir: root, headless: true }, network: { checkEgress: false }, ...extra }) as unknown as AppConfig;

test('FpAgentHarness honestly reports offline-config-consistency with no synthetic percentiles', () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-fp-honest-'));
  try {
    const p1 = loadOrCreatePersona('p1', join(root, 'p1'), { region: 'US', profilesRoot: root });
    const p2 = loadOrCreatePersona('p2', join(root, 'p2'), { region: 'JP', profilesRoot: root });
    const reloaded = [
      loadOrCreatePersona('p1', join(root, 'p1')),
      loadOrCreatePersona('p2', join(root, 'p2'))
    ];
    const events: AuditEvent[] = [
      { id: '1', sequence: 1, timestamp: new Date().toISOString(), run: 'r', action: 'click', status: 'success', detail: { pacedMs: 280, input: { pointerPaths: 1, clicks: 1, keystrokes: 0, pastes: 0 } } }
    ];
    const report = runFpAgentBenchmark([p1, p2], reloaded, events);
    assert.equal(report.mode, 'offline-config-consistency');
    assert.equal(report.liveProbeHint, LIVE_PROBE_HINT);
    assert.equal(report.distinctVisitorIds, true);
    assert.equal(report.distinctHardwareSignatures, true);
    assert.equal(report.restartStable, true);
    assert.equal(report.zeroConfigInconsistencies, true);
    assert.equal('humanPercentileMedian' in (report as unknown as Record<string, unknown>), false);
    assert.equal('totalDimensions' in (report as unknown as Record<string, unknown>), false);
    assert.equal('humanPercentileMedian' in (report.auditSummary as unknown as Record<string, unknown>), false);
    assert.equal(report.auditSummary.averagePacedMs, 280);
    assert.ok(report.notVerifiedOffline.includes('tls_ja3_ja4'));
  } finally {
    removeDir(root);
  }
});

test('liveProbe passes on real Chrome and Edge via StealthCdpProxy, reports explicit notVerified, and verifies profile isolation', async t => {
  const engines = (['chrome', 'edge'] as const).filter(kind => Boolean(findEngineExecutable(kind)));
  if (engines.length === 0) { t.skip('No Chrome or Edge binary installed'); return; }
  for (const engine of engines) {
    const root = mkdtempSync(join(tmpdir(), `wm-live-probe-${engine}-`));
    const config = configAt(root, {
      mode: 'desktop',
      profiles: {
        probe_a: { engine, geo: 'US' },
        probe_b: { engine, geo: 'JP' }
      }
    });
    const pool = new ExternalEnginePool(config, async () => 0);
    const pages = new Map<number, import('playwright-core').Page>();
    let nextId = 1;
    try {
      const report = await runLiveFingerprintProbe({
        config,
        openTab: async (url, profile) => {
          const page = await pool.openPage(profile, engine, () => undefined, url);
          await page.goto(url, { waitUntil: 'load' });
          const id = nextId++;
          pages.set(id, page);
          return { id };
        },
        closeTab: async id => {
          const page = pages.get(id);
          pages.delete(id);
          if (page && !page.isClosed()) await page.close();
        },
        livePage: id => pages.get(id)!,
        engineOf: page => pool.engineOf(page) ?? engine,
        snapshot: async id => await pages.get(id)!.evaluate(() => document.title)
      }, { profile: 'probe_a', compareProfile: 'probe_b' });

      assert.equal(report.mode, 'live-browser-probe');
      assert.equal(report.profile, 'probe_a');
      assert.equal(report.engine, engine);
      assert.equal(report.summary.ok, true, `${engine} unexpected failures: ${JSON.stringify(report.checks.filter(c => c.status === 'fail'))}`);
      assert.equal(pages.size, 0, `${engine} throwaway probe tabs must be closed in finally`);

      const byId = new Map(report.checks.map(c => [c.id, c]));
      const form = byId.get('form_factors');
      assert.ok(form);
      t.diagnostic(engine+' '+form.status+' '+form.detail);
      t.diagnostic(engine+' '+byId.get('service_worker_registration')?.detail);
      for (const mustPass of [
        'webdriver', 'natives', 'gpu_agreement', 'request_parity', 'window_fits_screen', 'worker_parity', 'oopif_parity', 'ua_ch_parity',
        'screen_dpr_matchmedia', 'canvas_idempotence', 'rect_agreement',
        'no_wm_globals', 'no_prepare_stack_trace', 'profile_isolation'
      ]) {
        // A server without a graphics card has nothing to compare, and the report says so.
        if (mustPass === 'gpu_agreement' && /gives no card/.test(byId.get(mustPass)?.detail ?? '')) continue;
        assert.equal(byId.get(mustPass)?.status, 'pass', `${engine}/${mustPass} should pass: ${JSON.stringify(byId.get(mustPass))}`);
      }
      assert.equal(byId.get('webrtc_no_rfc1918')?.status, 'not_verified', `${engine} direct profile must honestly mark WebRTC check not_verified`);
      assert.ok(report.notVerifiedReasons.tls_ja3_ja4, 'must list tls_ja3_ja4 in notVerifiedReasons');
      assert.ok(report.notVerifiedReasons.http2_fingerprint, 'must list http2_fingerprint in notVerifiedReasons');
      assert.ok(report.notVerifiedReasons.ip_reputation, 'must list ip_reputation in notVerifiedReasons');
      for (const id of ['navigation_continuity', 'popup_first_request']) {
        assert.ok(report.notVerifiedReasons[id], `${engine}: the report must identify the missing coverage: ${id}`);
        assert.ok(report.notVerified.some(item => item.id === id && item.reason === report.notVerifiedReasons[id]));
        assert.equal(byId.has(id), false, 'out-of-scope checks do not count as measurements');
      }
    } finally {
      await pool.closeAll();
      try { removeDir(root); } catch { /* ignore Windows handle lag */ }
    }
  }
});

test('liveProbe regression injections fail exact check ids (__wmLeak global & Worker language drift) and runs zero-outbound under host-resolver-rules', async t => {
  const exe = findEngineExecutable('chrome') ?? findEngineExecutable('edge') ?? findEngineExecutable('chromium');
  if (!exe) { t.skip('No Chrome/Edge/Chromium binary installed'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-probe-regress-'));
  const persona = loadOrCreatePersona('regress-p', join(root, 'regress-p'), { region: 'US' });
  const cdpPort = 30100 + Math.floor(Math.random() * 500);
  const proc = spawn(exe, [
    `--user-data-dir=${join(root, 'prof')}`,
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    '--disable-blink-features=AutomationControlled',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--headless=new',
    // A headless browser says so in shared workers, which only this switch reaches.
    `--user-agent=${withChromeVersion(persona.userAgent, persona.chromeFullVersion)}`,
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    'about:blank'
  ], { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok) break; } catch { /* wait */ }
    await new Promise(r => setTimeout(r, 100));
  }
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${cdpPort}`, { persona });
  const browser = await chromium.connectOverCDP(proxy.endpoint, { isLocal: true });
  try {
    // 1. Zero outbound requests with host-resolver-rules blocking all non-127.0.0.1 hosts
    const cleanFixture = await startProbeFixture({ frameHost: '127.0.0.1' });
    const page1 = await browser.contexts()[0].newPage();
    try {
      const clean = await probePage({ page: page1, fixture: cleanFixture, profile: 'regress-p', engine: 'chrome', isProxied: false });
      assert.equal(clean.summary.ok, true, `clean zero-outbound probe failed: ${JSON.stringify(clean.checks.filter(c => c.status === 'fail'))}`);
      assert.ok(cleanFixture.requests.length > 0 && cleanFixture.requests.every(r => r.host.startsWith('127.0.0.1:')));
      assert.equal(clean.checks.find(c => c.id === 'profile_isolation')?.status, 'not_verified');
    } finally {
      await page1.close();
      await cleanFixture.close();
    }

    // 2. Regression injection A: leaked __wmLeak global -> no_wm_globals MUST fail
    const leakFixture = await startProbeFixture({ frameHost: '127.0.0.1' });
    const page2 = await browser.contexts()[0].newPage();
    try {
      const leaked = await probePage({
        page: page2,
        fixture: leakFixture,
        profile: 'regress-p',
        engine: 'chrome',
        isProxied: false,
        beforeCollect: async p => { await p.evaluate(() => { (window as unknown as Record<string, unknown>).__wmLeak = 'injected'; }); }
      });
      const wmCheck = leaked.checks.find(c => c.id === 'no_wm_globals');
      assert.equal(wmCheck?.status, 'fail', 'injected __wmLeak must fail no_wm_globals');
      assert.equal(leaked.summary.ok, false);
    } finally {
      await page2.close();
      await leakFixture.close();
    }

    // 3. Regression injection B: tampered Worker language -> worker_parity MUST fail
    const driftFixture = await startProbeFixture({ frameHost: '127.0.0.1', tamperWorkerLanguages: ['xx-DRIFT'] });
    const page3 = await browser.contexts()[0].newPage();
    try {
      const drifted = await probePage({ page: page3, fixture: driftFixture, profile: 'regress-p', engine: 'chrome', isProxied: false });
      const workerCheck = drifted.checks.find(c => c.id === 'worker_parity');
      assert.equal(workerCheck?.status, 'fail', 'tampered worker language must fail worker_parity');
      assert.equal(drifted.summary.ok, false);
    } finally {
      await page3.close();
      await driftFixture.close();
    }

    // 4. Regression injection C: Error.prepareStackTrace hit -> no_prepare_stack_trace MUST fail
    const stackFixture = await startProbeFixture({ frameHost: '127.0.0.1' });
    const page4 = await browser.contexts()[0].newPage();
    try {
      const stackHit = await probePage({
        page: page4,
        fixture: stackFixture,
        profile: 'regress-p',
        engine: 'chrome',
        isProxied: false,
        beforeCollect: async p => { await p.evaluate('void new Error("simulated-cdp-leak").stack'); }
      });
      const stackCheck = stackHit.checks.find(c => c.id === 'no_prepare_stack_trace');
      assert.equal(stackCheck?.status, 'fail', 'triggered Error.prepareStackTrace must fail no_prepare_stack_trace');
      assert.equal(stackHit.summary.ok, false);
    } finally {
      await page4.close();
      await stackFixture.close();
    }
  } finally {
    await browser.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    try { proc.kill(); } catch { /* ignore */ }
    try { removeDir(root); } catch { /* ignore */ }
  }
});

test('GET /api/doctor/fingerprint is mounted via attachHealthApi and forwards profile query', async () => {
  const seenProfiles: Array<string | undefined> = [];
  const fakeRuntime = {
    health: async () => ({ ok: true }),
    doctorFingerprint: async (profile?: string) => {
      seenProfiles.push(profile);
      return {
        profile: profile ?? 'default',
        engine: 'chrome',
        mode: 'live-browser-probe' as const,
        probedAt: new Date().toISOString(),
        checks: [{ id: 'webdriver', status: 'pass' as const, detail: 'ok' }],
        summary: { total: 1, pass: 1, fail: 0, notVerified: 0, ok: true },
        notVerified: [{ id: 'tls_ja3_ja4', reason: 'out of scope' }],
        notVerifiedReasons: { tls_ja3_ja4: 'out of scope' }
      };
    }
  };
  const app = express();
  attachHealthApi(app, fakeRuntime as never);
  const server = await new Promise<import('node:http').Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api/doctor/fingerprint?profile=work`);
    assert.equal(res.status, 200);
    const body = await res.json() as { profile: string; mode: string; summary: { ok: boolean } };
    assert.equal(body.profile, 'work');
    assert.equal(body.mode, 'live-browser-probe');
    assert.equal(body.summary.ok, true);
    assert.deepEqual(seenProfiles, ['work']);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
