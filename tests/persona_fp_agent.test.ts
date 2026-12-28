import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { startStealthCdpProxy } from '../src/browser/engine/StealthCdpProxy.js';
import { runFpAgentBenchmark } from '../src/browser/persona/FpAgentHarness.js';
import { alignPersonaGeo, loadOrCreatePersona, retireProfilePersona } from '../src/browser/persona/PersonaCatalog.js';
import { validatePersona } from '../src/browser/persona/PersonaValidator.js';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import { removeDir } from './fixtures/removeDir.js';

test('per-profile Persona generation, restart stability, geo alignment, validation and retirement', () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-persona-'));
  try {
    const dirA = join(root, 'p-alpha');
    const dirB = join(root, 'p-beta');
    const pA1 = loadOrCreatePersona('p-alpha', dirA, { region: 'JP' });
    const pA2 = loadOrCreatePersona('p-alpha', dirA);
    const pB = loadOrCreatePersona('p-beta', dirB, { region: 'US' });

    assert.equal(pA1.visitorId, pA2.visitorId, 'same profile must keep identical visitorId across restarts');
    assert.notEqual(pA1.visitorId, pB.visitorId, 'distinct profiles must isolate visitorId');
    assert.equal(pA1.geo.timezone, 'Asia/Tokyo');
    assert.equal(pA1.geo.locale, 'ja-JP');
    assert.equal(pB.geo.timezone, 'America/Los_Angeles');
    assert.equal(validatePersona(pA1).ok, true);
    assert.equal(validatePersona(pB).ok, true);

    const aligned = alignPersonaGeo(pA1, dirA, { country: 'SG', source: 'ip' });
    assert.equal(aligned.geo.timezone, 'Asia/Singapore');
    assert.equal(aligned.geo.locale, 'en-SG');
    assert.equal(validatePersona(aligned).ok, true);

    // Invalid cross-OS/GPU combination must be rejected
    const broken = { ...pA1, os: 'Windows' as const, platform: 'MacIntel' as const };
    assert.equal(validatePersona(broken).ok, false);

    // Retire rotates persona generation and clears session cookies
    writeFileSync(join(dirA, 'waymark-session-cookies.json'), '[]');
    const retired = retireProfilePersona('p-alpha', dirA, { region: 'DE' });
    assert.equal(retired.generation, 2);
    assert.notEqual(retired.visitorId, pA1.visitorId);
    assert.equal(retired.geo.timezone, 'Europe/Berlin');
    assert.equal(existsSync(join(dirA, 'waymark-session-cookies.json')), false);
  } finally {
    removeDir(root);
  }
});

test('offline config consistency benchmark verifies static isolation, zero inconsistencies, and honest audit summary', () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-fp-bench-'));
  try {
    const p1 = loadOrCreatePersona('acc-1', join(root, 'acc-1'), { region: 'US', profilesRoot: root });
    const p2 = loadOrCreatePersona('acc-2', join(root, 'acc-2'), { region: 'JP', profilesRoot: root });
    const p3 = loadOrCreatePersona('acc-3', join(root, 'acc-3'), { region: 'SG', profilesRoot: root });
    const reloaded = [
      loadOrCreatePersona('acc-1', join(root, 'acc-1')),
      loadOrCreatePersona('acc-2', join(root, 'acc-2')),
      loadOrCreatePersona('acc-3', join(root, 'acc-3'))
    ];
    const events: AuditEvent[] = [
      { id: '1', sequence: 1, timestamp: new Date().toISOString(), run: 'r', action: 'click', status: 'success', detail: { pacedMs: 320, input: { pointerPaths: 1, clicks: 1, keystrokes: 0, pastes: 0 } } },
      { id: '2', sequence: 2, timestamp: new Date().toISOString(), run: 'r', action: 'type', status: 'success', detail: { pacedMs: 410, input: { pointerPaths: 1, clicks: 1, keystrokes: 18, pastes: 0 } } },
      { id: '3', sequence: 3, timestamp: new Date().toISOString(), run: 'r', action: 'scroll', status: 'success', detail: { pacedMs: 250, input: { pointerPaths: 0, clicks: 0, keystrokes: 0, pastes: 0 } } }
    ];
    const report = runFpAgentBenchmark([p1, p2, p3], reloaded, events);
    assert.equal(report.mode, 'offline-config-consistency');
    assert.match(report.liveProbeHint, /doctor fingerprint/);
    assert.equal(report.distinctVisitorIds, true);
    assert.equal(report.distinctHardwareSignatures, true);
    assert.equal(report.restartStable, true);
    assert.equal(report.zeroConfigInconsistencies, true);
    assert.equal(report.auditSummary.auditChecksOk, true);
    assert.equal(report.auditSummary.teleportClicks, 0);
    assert.equal(report.auditSummary.rawPasteLeaks, 0);
  } finally {
    removeDir(root);
  }
});

test('StealthCdpProxy injects coherent Persona overrides and native-looking getters in browser', async t => {
  const exe = findEngineExecutable('chrome') ?? findEngineExecutable('chromium');
  if (!exe) { t.skip('No Chrome/Chromium binary on test host'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-persona-live-'));
  // A launch settles the card by the machine's own; here it is simply given.
  const persona = { ...loadOrCreatePersona('live-jp', root, { region: 'JP' }), gpu: { basis: 'set' as const } };
  const port = 29900 + Math.floor(Math.random() * 200);
  const proc = spawn(exe, [`--user-data-dir=${join(root, 'prof')}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--headless=new', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${port}`, { persona });
  const srv = (await import('node:http')).createServer((_req, res) => { res.end('<h1>Persona Live</h1>'); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const srvPort = (srv.address() as { port: number }).port;
  try {
    const browser = await chromium.connectOverCDP(proxy.endpoint);
    const page = browser.contexts()[0].pages()[0];
    await page.goto(`http://127.0.0.1:${srvPort}/`);
    const probe = await page.evaluate(() => {
      const desc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency');
      const gl = document.createElement('canvas').getContext('webgl');
      const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
      return {
        platform: navigator.platform,
        cores: navigator.hardwareConcurrency,
        language: navigator.language,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        webdriver: navigator.webdriver,
        ownKeys: Object.getOwnPropertyNames(navigator).length,
        toStr: desc?.get ? Function.prototype.toString.call(desc.get) : '',
        renderer: dbg && gl ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : ''
      };
    });
    assert.equal(probe.platform, persona.platform);
    assert.equal(probe.cores, persona.hardwareConcurrency);
    assert.equal(probe.language, 'ja-JP');
    assert.equal(probe.tz, 'Asia/Tokyo');
    assert.equal(probe.webdriver, false);
    assert.match(probe.toStr, /\[native code\]/);
    if (probe.renderer) assert.equal(probe.renderer, persona.webgl.unmaskedRenderer);
    await browser.close();
  } finally {
    srv.close();
    await proxy.close();
    try { proc.kill(); } catch {}
    try { removeDir(root); } catch {}
  }
});
