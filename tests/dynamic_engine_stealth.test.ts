import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { startStealthCdpProxy } from '../src/browser/engine/StealthCdpProxy.js';
import { waitForCdpReady } from '../src/browser/engine/stealthChromium.js';
import { peekPersona } from '../src/browser/persona/PersonaCatalog.js';
import { bindPersonaToEngine } from '../src/browser/persona/IdentityResolver.js';
import { describeProfiles, ProfileConfigError, profileSettings, resolveEnginePolicy } from '../src/profiles.js';
import { removeDir } from './fixtures/removeDir.js';

test('engine policy resolves profile engine, host engineRules, and desktop/server defaults', () => {
  const cfg = {
    mode: 'desktop' as const,
    profiles: {
      'recruit-boss': { label: 'BOSS', engine: 'chrome' as const },
      'recruit-auto': { label: 'Auto', engine: 'auto' as const },
      'recruit-shell': { label: 'Shell' }
    },
    proxy: {},
    browser: {
      engineRules: [{ match: ['*.zhipin.com', 'zhipin.com'], engine: 'edge' as const }]
    }
  };
  assert.equal(resolveEnginePolicy(cfg, 'recruit-boss', 'https://example.com'), 'chrome');
  assert.equal(resolveEnginePolicy(cfg, 'recruit-shell', 'https://www.zhipin.com/web/user/'), 'edge');
  assert.equal(resolveEnginePolicy(cfg, 'recruit-shell', 'https://ehire.51job.com/'), 'auto');
  assert.equal(resolveEnginePolicy(cfg, 'recruit-auto', 'https://ehire.51job.com/'), 'auto');
  const listed = describeProfiles(cfg, '/tmp/wm');
  assert.equal(listed.find(p => p.name === 'recruit-boss')?.engine, 'chrome');

  assert.throws(
    () => profileSettings({ profiles: { bad: { engine: 'safari' as any } }, proxy: {} }),
    ProfileConfigError
  );
});

test('desktop loadConfig reads data/electron-settings.json and falls back/merges data/settings.json', () => {
  const prev = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'wm-cfg-'));
  try {
    mkdirSync(join(dir, 'config'), { recursive: true });
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'config/default.json'), JSON.stringify({
      settingsFile: './data/settings.json',
      server: { host: '127.0.0.1', port: 9410 },
      browser: { executablePath: 'auto', userDataDir: './data/profile', headless: false, settleMs: 100, readLimit: 1000, systemPasteSettleMs: 50, mouse: { minSteps: 4, maxSteps: 8, minDelayMs: 2, maxDelayMs: 4 }, ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 20 } },
      capabilities: { pointer: 'action.pointer.bezier', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
      audit: { directory: './data/audit', captureScreenshots: false },
      challenge: { pythonCommand: 'python3', pythonFallback: 'python3', timeoutMs: 5000, maxImageBytes: 100000, maxOcrAttempts: 1, maxAiAttempts: 1, autoSubmit: false }
    }));
    writeFileSync(join(dir, 'config/electron.json'), JSON.stringify({
      settingsFile: './data/electron-settings.json',
      server: { port: 9510 },
      browser: { headless: false, userDataDir: './data/electron-profile' },
      audit: { directory: './data/electron-audit' }
    }));
    writeFileSync(join(dir, 'data/settings.json'), JSON.stringify({
      profiles: { 'from-legacy': { label: 'Legacy' } }
    }));
    process.chdir(dir);
    const c1 = loadConfig('desktop', { quiet: true });
    assert.ok(c1.profiles?.['from-legacy']);

    writeFileSync(join(dir, 'data/electron-settings.json'), JSON.stringify({
      profiles: { 'from-electron': { label: 'Electron', engine: 'chrome' } }
    }));
    const c2 = loadConfig('desktop', { quiet: true });
    assert.ok(c2.profiles?.['from-legacy']);
    assert.equal(c2.profiles?.['from-electron']?.engine, 'chrome');
  } finally {
    process.chdir(prev);
    removeDir(dir);
  }
});

test('StealthCdpProxy blocks Runtime.enable console stack probe while preserving Playwright actions and frames', async t => {
  const exe = findEngineExecutable('chrome') ?? findEngineExecutable('chromium');
  if (!exe) { t.skip('No Chrome/Chromium binary on test host'); return; }

  const userDir = mkdtempSync(join(tmpdir(), 'wm-stealth-test-'));
  const port = 29400 + Math.floor(Math.random() * 400);
  const proc = spawn(exe, [
    `--user-data-dir=${userDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--headless=new',
    '--no-sandbox',
    'about:blank'
  ], { stdio: 'ignore' });

  let engineChrome: string | undefined;
  let applied = 0;
  const proxy = await (async () => {
    // The profile's persona, bound to this engine's own Chrome version, as ExternalEngines hands it over (issue #15).
    engineChrome = await waitForCdpReady(port, { exitCode: null }, 30_000, userDir);
    const persona = bindPersonaToEngine(peekPersona('stealth-test', userDir), engineChrome);
    return await startStealthCdpProxy(`http://127.0.0.1:${port}`, { stealthShell: true, persona, onApplied: () => { applied++; } });
  })();

  const htmlServer = (await import('node:http')).createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/inner' ? '<span>inner-ok</span>' : '<button id="btn" onclick="document.title=\'clicked\'">Go</button><iframe src="/inner"></iframe>');
  });
  await new Promise<void>(r => htmlServer.listen(0, '127.0.0.1', () => r()));
  const htmlPort = (htmlServer.address() as { port: number }).port;

  try {
    const browser = await chromium.connectOverCDP(proxy.endpoint);
    const page = browser.contexts()[0].pages()[0];
    await page.goto(`http://127.0.0.1:${htmlPort}/`);

    const probe = await page.evaluate(async () => {
      let stackGetterCalled = false;
      const err = new Error('probe');
      Object.defineProperty(err, 'stack', { get() { stackGetterCalled = true; return ''; } });
      console.debug(err);
      const brands = (navigator as any).userAgentData ? (navigator as any).userAgentData.brands.map((b: any) => b.brand) : [];
      return {
        stackGetterCalled,
        chromeKeys: Object.keys((window as any).chrome || {}),
        brands,
        ua: navigator.userAgent,
        outerDelta: Math.abs(window.outerWidth - window.innerWidth)
      };
    });

    assert.equal(probe.stackGetterCalled, false, 'Runtime.enable Error.stack console serialization must not trigger');
    assert.ok(probe.chromeKeys.includes('app') && probe.chromeKeys.includes('csi'));
    assert.ok(probe.brands.includes('Google Chrome'), `expected Google Chrome in brands: ${JSON.stringify(probe.brands)}`);
    assert.ok(engineChrome && probe.ua.includes(`Chrome/${engineChrome.split('.')[0]}.0.0.0 `), `the persona carries the engine's own version: ${probe.ua}`);
    assert.ok(applied > 0, 'the proxy reports the persona as applied');
    assert.ok(probe.outerDelta <= 160);

    await page.locator('#btn').click();
    assert.equal(await page.title(), 'clicked');
    assert.equal(await page.frames()[1].evaluate(() => document.body.innerText.trim()), 'inner-ok');
    await browser.close();

    // Verify StealthCdpProxy synthesizes executionContextCreated when Page.addScriptToEvaluateOnNewDocument arrives after Runtime.enable
    const listResp = await fetch(`${proxy.endpoint}/json/list`);
    const pages = await listResp.json() as Array<{ id: string; webSocketDebuggerUrl?: string; type: string }>;
    const target = pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl) ?? pages[0];
    assert.ok(target?.webSocketDebuggerUrl, 'expected CDP page target for world race check');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => { ws.addEventListener('open', () => res(), { once: true }); ws.addEventListener('error', rej, { once: true }); });
    const events: any[] = [];
    const send = (id: number, method: string, params: Record<string, unknown> = {}) => new Promise<any>((res, rej) => {
      const onMsg = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id === id) { ws.removeEventListener('message', onMsg); if (msg.error) rej(new Error(msg.error.message)); else res(msg.result); }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (!msg.id && msg.method === 'Runtime.executionContextCreated') events.push(msg.params);
    });
    await send(1, 'Page.enable');
    await send(2, 'Runtime.enable');
    await send(3, 'Page.addScriptToEvaluateOnNewDocument', { source: 'window.__wmWorldTest = 1;', worldName: '__waymark_late_world' });
    await new Promise(r => setTimeout(r, 150));
    ws.close();
    assert.ok(events.some(e => e.context?.name === '__waymark_late_world' && e.context?.auxData?.type === 'isolated'), `expected synthesized world event, got ${JSON.stringify(events)}`);
  } finally {
    htmlServer.close();
    await proxy.close();
    try { proc.kill(); } catch {}
    try { removeDir(userDir); } catch {}
  }
});
