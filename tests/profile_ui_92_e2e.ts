// Issue #92 real-browser dual-viewport E2E (Phone 390x844 touch + Desktop 1440x900 fine pointer)
// Verifies accurate settings file provenance, visual profile CRUD, Chrome migration dryRun preview,
// zero console/page errors, zero horizontal overflow, zero button/input clipping or overlap, and saves screenshots.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';
import { removeDir } from './fixtures/removeDir.js';

const shotsDir = process.env.WAYMARK_E2E_SHOTS || join(tmpdir(), 'waymark-profile-ui');
mkdirSync(shotsDir, { recursive: true });

const root = mkdtempSync(join(tmpdir(), 'waymark-92-ui-e2e-'));
const settingsPath = join(root, 'data', 'electron-settings.json');
const userDataDir = join(root, 'data', 'electron-profile');
mkdirSync(join(root, 'data'), { recursive: true });
mkdirSync(join(userDataDir, 'profiles', 'legacy-el'), { recursive: true });
writeFileSync(join(userDataDir, 'profiles', 'legacy-el', 'waymark-session-cookies.json'), JSON.stringify({
  savedAt: Date.now(),
  cookies: [
    { name: 'session_id', value: 'demo', domain: '.douyin.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
  ],
}));
writeFileSync(settingsPath, JSON.stringify({
  profiles: {
    'legacy-el': { label: '旧版抖音号', color: '#e8590c', engine: 'electron' },
  },
}, null, 2));

const probe = createServer();
const port = await new Promise<number>(resolve => probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port)));
await new Promise<void>(resolve => probe.close(() => resolve()));

const baseCfg = loadConfig('desktop', { form: './config/electron.json', quiet: true });
const config = {
  ...baseCfg,
  mode: 'desktop' as const,
  uiLanguage: 'zh-CN',
  settingsFile: settingsPath,
  server: { ...baseCfg.server, host: '127.0.0.1', port },
  browser: {
    ...baseCfg.browser,
    userDataDir,
    headless: true,
    openHomeOnStartup: false,
    restoreWorkspace: false,
    ambientMouse: { ...baseCfg.browser.ambientMouse, enabled: false },
  },
  audit: { ...baseCfg.audit, directory: join(root, 'audit'), captureScreenshots: false },
  taskDirectory: join(root, 'tasks'),
  profiles: {
    'legacy-el': { label: '旧版抖音号', color: '#e8590c', engine: 'electron' as const },
  },
};

const audit = new AuditLog(config.audit.directory);
const capabilities = createLocalCapabilities(config);
const runtime = new BrowserRuntime(config, audit, capabilities);
const challenges = new ChallengeBroker(runtime, config, capabilities);
const server = await startServer(config, runtime, challenges);
const baseUrl = `http://${config.server.host}:${config.server.port}`;

async function assertLayoutInvariants(page: Page, viewportWidth: number, label: string, requireTouchTargets: boolean): Promise<void> {
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    // On a phone the pane lies over the list.
    const pane = document.querySelector('.wl-pane:not([hidden])');
    const card = pane && getComputedStyle(pane).position === 'fixed' ? pane : document.querySelector('.wl.ac');
    const controls = [...(card?.querySelectorAll('button, input, select') ?? [])]
      .filter(el => {
        const style = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      })
      .map(el => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          id: el.id || el.getAttribute('data-act') || el.className,
          isSwatch: el.classList.contains('prof-swatch'),
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      });
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      bodyText: document.body.innerText,
      controls,
    };
  });

  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`
  );
  assert.equal(metrics.bodyText.includes('config/local.json'), false, `[${label}] Misleading config/local.json still visible`);

  for (const c of metrics.controls) {
    assert.ok(c.left >= -1 && c.right <= viewportWidth + 1, `[${label}] Control clipped horizontally: ${JSON.stringify(c)}`);
    if (requireTouchTargets && !c.isSwatch) {
      assert.ok(c.height >= 36, `[${label}] Touch target too small (<36px): ${JSON.stringify(c)}`);
    }
  }
  for (let i = 0; i < metrics.controls.length; i++) {
    for (let j = i + 1; j < metrics.controls.length; j++) {
      const a = metrics.controls[i];
      const b = metrics.controls[j];
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      assert.ok(
        !(overlapX > 2 && overlapY > 2),
        `[${label}] Overlapping controls: ${a.id} (${a.left},${a.top},${a.right},${a.bottom}) vs ${b.id} (${b.left},${b.top},${b.right},${b.bottom})`
      );
    }
  }
}

const row = (name: string) => `[data-row="${name}"]`;
async function choose(page: Page, name: string, item: string): Promise<void> {
  if (!await page.locator(`${row(name)}.on`).count()) {
    if (await page.locator('.wl-pane').isVisible()) await page.click('.wl-pane [data-shut]');
    await page.click(`${row(name)} [data-open]`);
  }
  if (item === '编辑') { await page.click('.wl-pane [data-do=edit]'); return; }
  await page.click('.wl-pane [data-do=more]');
  await page.locator('.menu button', { hasText: item }).click();
}

async function runViewportFlow(
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  opts: {
    name: string;
    viewport: { width: number; height: number };
    hasTouch: boolean;
    isMobile: boolean;
    shotFile: string;
    profileName: string;
  }
): Promise<void> {
  const ctx = await browser.newContext({
    viewport: opts.viewport,
    hasTouch: opts.hasTouch,
    isMobile: opts.isMobile,
  });
  const page = await ctx.newPage();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => pageErrors.push(err.message));

  try {
    await page.goto(`${baseUrl}/home#/settings?section=help`);
    const path = await page.locator('[data-setting=settings-file] .set-also').textContent({ timeout: 10_000 });
    assert.ok(path?.includes('electron-settings.json'), `[${opts.name}] Missing real settings path: ${path}`);
    // The address of the section up to 0.30 still leads to the accounts.
    await page.goto(`${baseUrl}/home#/settings?section=profiles`);
    await page.waitForSelector('.wl.ac [data-row]', { timeout: 10_000 });
    await page.waitForTimeout(150);

    // 1. Initial layout & settings provenance check
    await assertLayoutInvariants(page, opts.viewport.width, `${opts.name}:initial`, opts.hasTouch);

    // 2. Visually create a new profile
    await page.click('[data-do="new"]');
    await page.fill('#prof-new-label', `QA ${opts.name}`);
    await page.selectOption('#prof-new-exit', 'direct');
    await page.click('#profile-create-form summary');
    await page.fill('#prof-new-name', opts.profileName);
    await page.selectOption('#prof-new-engine', 'chrome');
    await page.click('#prof-new-submit');
    // What was made is open; on a phone that lies over the list, which has it as well.
    await page.waitForSelector(`${row(opts.profileName)}.on`, { state: 'attached', timeout: 10_000 });
    await page.locator('.wl-pane h2', { hasText: `QA ${opts.name}` }).waitFor();
    assert.equal(JSON.parse(readFileSync(settingsPath, 'utf8')).profiles[opts.profileName].proxy, 'direct');
    await page.waitForTimeout(150);
    await assertLayoutInvariants(page, opts.viewport.width, `${opts.name}:after-create`, opts.hasTouch);

    // 3. Edit the newly created profile (label & color)
    await choose(page, opts.profileName, '编辑');
    await page.waitForSelector('#prof-edit-label', { timeout: 5_000 });
    await page.fill('#prof-edit-label', `QA ${opts.name} 已编辑`);
    await page.fill('#prof-edit-color', '#2f9e44');
    await page.click('#layer .btn.primary');
    await page.waitForFunction(
      ([name, expected]) => document.querySelector(`[data-row="${name}"] .wl-name`)?.textContent?.includes(expected),
      [opts.profileName, '已编辑'],
      { timeout: 10_000 }
    );

    // Capture clean screenshot of the accounts without transient toast
    await page.waitForSelector('#toast', { state: 'hidden', timeout: 5_000 }).catch(() => undefined);
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(shotsDir, opts.shotFile), fullPage: false });

    // 4. Trigger migration dryRun preview dialog on legacy-el
    await choose(page, 'legacy-el', '迁移到 Chrome');
    await page.waitForSelector('#layer .dialog', { timeout: 5_000 });
    const dialogText = await page.locator('#layer .dialog').innerText();
    assert.ok(dialogText.includes('douyin.com'), `[${opts.name}] migration preview should list douyin.com: ${dialogText}`);
    assert.ok(dialogText.includes('1'), `[${opts.name}] migration preview should show 1 cookie: ${dialogText}`);
    // Dismiss preview without modifying legacy-el so both viewports test the same preview cleanly
    await page.click('#layer .dialog .btn:not(.primary)');
    await page.waitForSelector('#layer', { state: 'hidden', timeout: 5_000 });

    // 5. Delete the newly created profile
    await choose(page, opts.profileName, '移到回收站');
    await page.waitForSelector('#layer .dialog .btn.danger', { timeout: 5_000 });
    await page.click('#layer .dialog .btn.danger');
    await page.waitForSelector(row(opts.profileName), { state: 'detached', timeout: 10_000 });

    const persisted = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(persisted.profiles?.[opts.profileName], undefined, `[${opts.name}] deleted profile must be removed from settingsFile`);
    assert.deepEqual(consoleErrors, [], `[${opts.name}] unexpected console errors`);
    assert.deepEqual(pageErrors, [], `[${opts.name}] unexpected page errors`);
    console.log(`[PASS] ${opts.name} (${opts.viewport.width}x${opts.viewport.height}) -> ${join(shotsDir, opts.shotFile)}`);
  } finally {
    await ctx.close();
  }
}

const executablePath = findEngineExecutable('chrome') ?? findEngineExecutable('edge') ?? findEngineExecutable('chromium');
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });

try {
  await runViewportFlow(browser, {
    name: 'phone',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    shotFile: 'phone-profiles-92.png',
    profileName: 'qa-phone-chrome',
  });
  await runViewportFlow(browser, {
    name: 'desktop',
    viewport: { width: 1440, height: 900 },
    hasTouch: false,
    isMobile: false,
    shotFile: 'desktop-profiles-92.png',
    profileName: 'qa-desktop-chrome',
  });
  console.log('PROFILE UI #92 DUAL-VIEWPORT E2E PASS');
} finally {
  await browser.close().catch(() => undefined);
  await server.close().catch(() => undefined);
  await runtime.close().catch(() => undefined);
  await capabilities.close().catch(() => undefined);
  try { removeDir(root); } catch { /* transient Windows handle */ }
}
