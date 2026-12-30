import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import { hostGeo } from '../src/browser/network/egressGeo.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { loadOrCreatePersona, personaFile } from '../src/browser/persona/PersonaCatalog.js';
import { buildPersonaInitScript } from '../src/browser/persona/PersonaInjector.js';
import { PersonaValidationError, validatePersona } from '../src/browser/persona/PersonaValidator.js';
import { CHROME_DEVICE_MEMORY_BUCKETS, hardwareSignature, hostOsFamily, isChromeDeviceMemoryBucket } from '../src/core/personaSpec.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const HOST_GEO = hostGeo('en-US', 'America/New_York');
const configAt = (root: string, extra: Record<string, unknown> = {}) =>
  ({ settingsFile: join(root, 'settings.json'), browser: { userDataDir: root }, network: { checkEgress: false }, ...extra }) as unknown as AppConfig;

test('same-OS-first sampling without replacement across simulated win32 / darwin / linux (10 profiles each)', () => {
  const scenarios: Array<{ platform: NodeJS.Platform; release?: string; expectedOs: 'Windows' | 'macOS' | 'Linux' }> = [
    { platform: 'win32', release: '10.0.22631', expectedOs: 'Windows' },
    { platform: 'darwin', expectedOs: 'macOS' },
    { platform: 'linux', expectedOs: 'Linux' }
  ];
  for (const { platform, release, expectedOs } of scenarios) {
    const root = mkdtempSync(join(tmpdir(), `wm-coherence-${platform}-`));
    try {
      const signatures = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const name = `prof-${i}`;
        const persona = loadOrCreatePersona(name, join(root, name), {
          hostPlatform: platform,
          hostRelease: release,
          profilesRoot: root
        });
        assert.equal(persona.os, expectedOs, `${platform} profile ${i} must match host OS`);
        assert.ok(persona.deviceMemory <= 8, `${platform} profile ${i} deviceMemory must be <= 8`);
        assert.ok(isChromeDeviceMemoryBucket(persona.deviceMemory), `${platform} profile ${i} deviceMemory must be a valid Chrome bucket`);
        assert.ok((CHROME_DEVICE_MEMORY_BUCKETS as readonly number[]).includes(persona.deviceMemory));
        assert.ok(persona.webgl.maxViewportDims[0] >= 16384 && persona.webgl.maxViewportDims[1] >= 16384, 'real GPU maxViewportDims');
        if (platform === 'win32' && release === '10.0.22631') {
          assert.ok(!persona.templateId.startsWith('win10-'), `Win11 host must filter out Win10 templates (got ${persona.templateId})`);
        }
        const sig = hardwareSignature(persona);
        assert.equal(persona.hardwareSignature, sig);
        assert.equal(signatures.has(sig), false, `${platform} profile ${i} duplicated hardware signature ${sig} before pool exhaustion`);
        signatures.add(sig);
        const validation = validatePersona(persona, { hostPlatform: platform });
        assert.equal(validation.ok, true, `${platform} profile ${i} validation failed: ${validation.errors.join('; ')}`);
      }
      assert.equal(signatures.size, 10, `${platform} must produce 10 distinct hardware signatures`);
    } finally {
      removeDir(root);
    }
  }
});

test('explicit cross-OS persona requires personaOs and surfaces crossOsWarning in ProfileReport', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-cross-os-'));
  try {
    const foreignOs = hostOsFamily() === 'windows' ? 'macos' : 'windows';
    const config = configAt(root, {
      mode: 'desktop',
      profiles: {
        same: {},
        foreign: { personaOs: foreignOs, allowCrossOs: true }
      }
    });
    const report = new ProfileReport(config, {
      counts: async () => new Map(),
      route: () => undefined,
      sessionFetch: () => undefined,
      openContext: () => undefined
    });
    const byName = new Map((await report.list()).map(item => [item.name, item]));
    assert.equal(byName.get('same')?.crossOsWarning, undefined);
    assert.equal(byName.get('same')?.personaValid, true);
    assert.equal(byName.get('foreign')?.crossOsWarning, true);
    assert.equal(byName.get('foreign')?.personaValid, true);
  } finally {
    removeDir(root);
  }
});

test('PersonaValidator and launchIdentity reject illegal personas before launch with structured reasons', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-invalid-persona-'));
  try {
    const base = loadOrCreatePersona('valid-base', join(root, 'valid-base'), { hostPlatform: 'win32', hostRelease: '10.0.22631' });

    // 1. Cross-OS persona without allowCrossOs
    const macOnWin = loadOrCreatePersona('mac-src', join(root, 'mac-src'), { hostPlatform: 'darwin' });
    const crossNoFlag = { ...macOnWin, profile: 'bad-cross', allowCrossOs: false };
    const rCross = validatePersona(crossNoFlag, { hostPlatform: 'win32' });
    assert.equal(rCross.ok, false);
    assert.ok(rCross.issues.some(i => i.code === 'CROSS_OS_DISALLOWED'));

    // 2. Illegal deviceMemory (Chrome never says more than 32)
    const badMem = { ...base, profile: 'bad-mem', deviceMemory: 64 };
    const rMem = validatePersona(badMem, { hostPlatform: 'win32' });
    assert.equal(rMem.ok, false);
    assert.ok(rMem.issues.some(i => i.code === 'INVALID_DEVICE_MEMORY'));

    // 3. languages[0] contradicting locale
    const badLang = { ...base, profile: 'bad-lang', geo: { ...base.geo, locale: 'ja-JP', languages: ['en-US', 'en'], acceptLanguage: 'ja-JP,ja;q=0.9' } };
    const rLang = validatePersona(badLang, { hostPlatform: 'win32' });
    assert.equal(rLang.ok, false);
    assert.ok(rLang.issues.some(i => i.code === 'INVALID_GEO_CLOSURE'));

    // 4. Engine brand mismatch (Firefox UA on Edge) and screen bounds violation
    const badBrand = { ...base, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0' };
    assert.ok(validatePersona(badBrand, { hostPlatform: 'win32', engine: 'edge' }).issues.some(i => i.code === 'INVALID_ENGINE_BRAND'));
    const badWindow = validatePersona(base, { hostPlatform: 'win32', windowSize: { width: base.screen.availWidth + 200, height: 600 } });
    assert.ok(badWindow.issues.some(i => i.code === 'INVALID_SCREEN_BOUNDS'));

    // Verify launchIdentity rejects all three persisted illegal personas before launch
    const config = configAt(root, { profiles: { 'bad-cross': {}, 'bad-mem': {}, 'bad-lang': {} } });
    for (const [name, broken, expectedCode] of [
      ['bad-cross', crossNoFlag, 'CROSS_OS_DISALLOWED'],
      ['bad-mem', badMem, 'INVALID_DEVICE_MEMORY'],
      ['bad-lang', badLang, 'INVALID_GEO_CLOSURE']
    ] as const) {
      const dir = join(root, 'profiles', name);
      loadOrCreatePersona(name, dir, { hostPlatform: 'win32' });
      writeFileSync(personaFile(dir), JSON.stringify(broken, null, 2));
      await assert.rejects(
        () => launchIdentity({ config, profile: name, engine: 'chrome', host: HOST_GEO, hostPlatform: 'win32' }),
        err => err instanceof PersonaValidationError && err.codes.includes(expectedCode),
        `launchIdentity must reject ${name} with ${expectedCode}`
      );
    }
  } finally {
    removeDir(root);
  }
});

test('macOS accepts an external display at 1x as well as a 2x display', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-display-'));
  const launch = (screen: string) => launchIdentity({
    config: configAt(root, { profiles: { monitor: { device: { screen } } } }),
    profile: 'monitor', engine: 'chrome', host: HOST_GEO, hostPlatform: 'darwin'
  });
  try {
    for (const [screen, expected] of [['1920x1080', 1], ['2560x1440', 1], ['1920x1080@2', 2]] as const) {
      const { identity } = await launch(screen);
      assert.ok(identity.mode === 'persona');
      assert.equal(identity.persona.os, 'macOS');
      const { width, height, dpr } = identity.persona.screen;
      assert.deepEqual([`${width}x${height}`, dpr], [screen.split('@')[0], expected]);
    }
    await assert.rejects(launch('1536x864@1.25'), error =>
      error instanceof PersonaValidationError && error.issues.some(issue => issue.field === 'screen.dpr'));
  } finally { removeDir(root); }
});

test('real browser local page: zero __wm* globals, idempotent canvas.toDataURL(), and rect API agreement (default & compat noise)', async t => {
  const exe = findEngineExecutable('chrome') ?? findEngineExecutable('edge') ?? findEngineExecutable('chromium');
  if (!exe) { t.skip('No Chrome/Edge/Chromium binary installed'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-injector-live-'));
  const srv = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><body>
      <canvas id="c" width="200" height="50"></canvas>
      <div id="box" style="display:inline-block;width:111.3px;height:41.7px;margin:5px;">box</div>
    </body></html>`);
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  try {
    const persona = loadOrCreatePersona('lie-free', root, { region: 'US' });
    for (const compatNoise of [false, true]) {
      const context = await browser.newContext();
      try {
        await context.addInitScript(buildPersonaInitScript(persona, { compatNoise }));
        const page = await context.newPage();
        await page.goto(url, { waitUntil: 'load' });
        const result = await page.evaluate(`(() => {
          const isWm = k => k.toLowerCase().startsWith('__wm');
          const c = document.getElementById('c');
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#224488';
          ctx.fillRect(0, 0, 120, 40);
          ctx.fillStyle = '#ffffff';
          ctx.fillText('coherence-check', 8, 24);
          const d1 = c.toDataURL();
          const d2 = c.toDataURL();
          const el = document.getElementById('box');
          const br = el.getBoundingClientRect();
          const cr = el.getClientRects()[0];
          return {
            winWm: Object.getOwnPropertyNames(window).filter(isWm),
            winSymWm: Object.getOwnPropertySymbols(window).map(s => String(s.description || '')).filter(isWm),
            toStrWm: Object.getOwnPropertyNames(Function.prototype.toString).filter(isWm),
            canvasEqual: d1 === d2 && d1.startsWith('data:image/png;base64,'),
            rectEqual: br.x === cr.x && br.y === cr.y && br.width === cr.width && br.height === cr.height,
            deviceMemory: navigator.deviceMemory
          };
        })()`) as {
          winWm: string[];
          winSymWm: string[];
          toStrWm: string[];
          canvasEqual: boolean;
          rectEqual: boolean;
          deviceMemory?: number;
        };
        assert.deepEqual(result.winWm, [], `compatNoise=${compatNoise}: window must have zero __wm* own properties`);
        assert.deepEqual(result.winSymWm, [], `compatNoise=${compatNoise}: window must have zero __wm* symbols`);
        assert.deepEqual(result.toStrWm, [], `compatNoise=${compatNoise}: Function.prototype.toString must have zero __wm* properties`);
        assert.equal(result.canvasEqual, true, `compatNoise=${compatNoise}: c.toDataURL() must be 100% idempotent`);
        assert.equal(result.rectEqual, true, `compatNoise=${compatNoise}: getBoundingClientRect() must match getClientRects()[0]`);
        assert.ok((result.deviceMemory ?? 0) <= 8, 'navigator.deviceMemory must stay <= 8');
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
    srv.close();
    removeDir(root);
  }
});
