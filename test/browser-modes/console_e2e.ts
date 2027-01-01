import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, type Locator } from 'playwright-core';
import { resolveBrowserExecutable } from '../../src/browser/runtimeHelpers.js';
import { runtimeStateOf } from '../../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../../src/browser/session/RuntimeState.js';
import { accessServer } from '../../tests/fixtures/accessServer.js';

type Mode = 'original' | 'compat' | 'kernel';

async function inspect(card: Locator, name: string) {
  await card.scrollIntoViewIfNeeded();
  const issues = await card.evaluate(async node => {
    await document.fonts.ready;
    const problems: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth + 1) problems.push('page overflow');
    const box = node.getBoundingClientRect();
    if (box.top < -1 || box.bottom > innerHeight + 1) problems.push('card outside viewport');
    const controls = [...node.querySelectorAll<HTMLElement>('input,button,select')];
    for (const el of [node, ...node.querySelectorAll<HTMLElement>('*')]) {
      const rect = el.getBoundingClientRect();
      const css = getComputedStyle(el);
      if (css.display === 'none' || el.matches('option')) continue;
      const key = el.id || el.className || el.tagName;
      if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) problems.push(key + ': horizontal clipping');
      if (el.clientHeight && el.scrollHeight > el.clientHeight + 1 && /hidden|clip/.test(css.overflowY)) problems.push(key + ': vertical clipping');
      if (rect.width && (rect.left < -1 || rect.right > innerWidth + 1 || rect.left < box.left - 1 || rect.right > box.right + 1)) problems.push(key + ': outside card');
    }
    for (const [i, el] of controls.entries()) {
      const r = el.getBoundingClientRect(), key = el.id || el.getAttribute('value');
      if (r.width < 10 || r.height < 10 || r.top < box.top - 1 || r.bottom > box.bottom + 1) problems.push(key + ': collapsed or clipped');
      for (const other of controls.slice(0, i)) {
        const b = other.getBoundingClientRect();
        if (r.right > b.left && r.left < b.right && r.bottom > b.top && r.top < b.bottom) problems.push(key + ': overlapping controls');
      }
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (y >= 0 && y < innerHeight && !el.matches(':disabled') && !el.contains(document.elementFromPoint(x, y))) problems.push(key + ': obscured');
    }
    return problems;
  });
  if (process.env.WAYMARK_E2E_SHOTS) {
    mkdirSync(process.env.WAYMARK_E2E_SHOTS, { recursive: true });
    await card.page().screenshot({ path: join(process.env.WAYMARK_E2E_SHOTS, name + '.png'), animations: 'disabled' });
  }
  assert.deepEqual(issues, [], name);
}

for (const touch of [false, true]) {
  const form = touch ? 'phone' : 'desktop';
  test('Browser mode: new accounts, existing accounts and recovery on ' + form, { timeout: 90_000 }, async t => {
    const executablePath = resolveBrowserExecutable('auto');
    assert.ok(executablePath);
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(() => browser.close());
    const server = await accessServer();
    t.after(() => server.close());
    server.config.uiLanguage = touch ? 'zh-CN' : 'en';
    // The fixture has no real profile windows. Keep the real HTTP, validation and persistence paths.
    const driver = runtimeStateOf<RuntimeState>(server.runtime)?.driver;
    assert.ok(driver);
    driver.reconfigureProfile = async () => undefined;
    const page = await browser.newPage({
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: touch, hasTouch: touch, locale: touch ? 'zh-CN' : 'en-US',
    });
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
    page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname); });
    await page.route('**/*', route => new URL(route.request().url()).origin === server.base ? route.continue() : route.abort());
    const card = page.locator('#browser-mode-card'), scope = card.locator('#browser-mode-scope');
    const save = card.locator('#browser-mode-save'), refresh = card.locator('#browser-mode-refresh');
    const choice = (value: Mode) => card.locator('input[name="browser-mode"][value="' + value + '"]');
    const activate = (target: Locator) => touch ? target.tap() : target.click();
    const selected = async (profile: string, mode: Mode) => {
      await scope.locator('option[value="' + profile + '"]').waitFor({ state: 'attached' });
      if (await scope.inputValue() !== profile) await scope.selectOption(profile);
      await choice(mode).and(page.locator(':checked')).waitFor();
    };
    const check = async (name: string) => {
      await inspect(card, form + '-' + name);
      assert.deepEqual(errors, [], name);
    };
    const settings = async (): Promise<Record<string, string>> => {
      const res = await server.send('/api/settings');
      assert.equal(res.status, 200);
      const modes = Object.fromEntries(res.body.profiles.map((p: { name: string; browserMode: Mode }) => [p.name, p.browserMode]));
      return { next: res.body.newProfileMode, kernel: res.body.kernelStatus, ...modes };
    };
    const apply = async (profile: string, mode: Mode) => {
      assert.equal(await scope.inputValue(), profile);
      await activate(choice(mode));
      assert.ok(await choice(mode).isChecked());
      const path = profile ? '/api/profiles/' + profile : '/api/settings';
      const [res] = await Promise.all([
        page.waitForResponse(r => r.url() === server.base + path && r.request().method() === (profile ? 'PATCH' : 'POST')),
        touch ? save.tap() : save.press('Enter'),
      ]);
      assert.equal(res.status(), 200, (await res.json()).error);
      assert.equal(res.request().postDataJSON()[profile ? 'browserMode' : 'newProfileMode'], profile && mode === 'original' ? '' : mode);
      await scope.and(page.locator(':enabled')).waitFor();
      const status = card.locator('#browser-mode-status');
      assert.ok((await status.innerText()).trim() && !await status.evaluate(el => el.classList.contains('bad')));
      assert.ok(await save.isDisabled());
      assert.equal((await settings())[profile || 'next'], mode);
      await selected(profile, mode);
    };

    await page.goto(server.base + '/home#/settings?section=general');
    const pointer = touch ? '(pointer: coarse) and (hover: none)' : '(pointer: fine) and (hover: hover)';
    assert.ok(await page.evaluate(query => matchMedia(query).matches, pointer));
    await selected('', 'original');
    assert.equal(await card.locator('h3').innerText(), touch ? '浏览器模式' : 'Browser mode');
    assert.ok(await choice('kernel').isDisabled());
    await check('unconfigured');
    await selected('default', 'original');
    assert.ok(await choice('compat').isDisabled() && await save.isDisabled());
    await check('locked');
    await selected('', 'original');
    await apply('', 'compat');
    await check('saved');
    assert.equal((await server.send('/api/profiles', { body: { name: 'demo', engine: 'auto' } })).status, 200);
    await page.reload();
    await selected('', 'compat');
    await selected('demo', 'compat');
    await selected('work', 'original');
    assert.ok(await choice('kernel').isDisabled());
    await apply('work', 'compat');
    await page.reload();
    await selected('work', 'compat');
    await check('compat');
    await apply('work', 'original');
    assert.deepEqual(await settings(), { next: 'compat', kernel: 'unconfigured', default: 'original', work: 'original', demo: 'compat' });

    // A stock local browser stands in for a verified path. This test never launches a profile engine.
    const pin = { path: executablePath, sha256: createHash('sha256').update(readFileSync(executablePath)).digest('hex') };
    server.config.browser.modeKernel = pin;
    await activate(refresh);
    await choice('kernel').and(page.locator(':enabled')).waitFor();
    await selected('work', 'original');
    await apply('work', 'kernel');
    await page.reload();
    await selected('work', 'kernel');
    assert.match(await card.locator('#browser-mode-note').innerText(), /Chromium/);
    await check('kernel');
    await selected('', 'compat');
    await apply('', 'kernel');
    assert.equal((await server.send('/api/profiles', { body: { name: 'fixed', engine: 'chrome' } })).status, 200);
    assert.equal((await server.send('/api/profiles', { body: { name: 'later' } })).status, 200);
    assert.equal((await settings()).fixed, 'original');
    assert.equal((await settings()).later, 'kernel');
    // A stale pin must disable kernel selection, not prevent reverting an existing selection.
    server.config.browser.modeKernel = { ...pin, sha256: '0'.repeat(64) };
    await activate(refresh);
    await scope.and(page.locator(':enabled')).waitFor();
    assert.equal((await settings()).kernel, 'invalid');
    await selected('work', 'kernel');
    assert.ok(await choice('kernel').isDisabled());
    assert.doesNotMatch(await card.locator('#browser-mode-note').innerText(), /Chromium/);
    await check('invalid');
    await apply('work', 'original');
    await selected('', 'kernel');
    await apply('', 'original');
    server.config.browser.modeKernel = pin;
    await page.reload();
    await selected('', 'original');
    await selected('work', 'original');
    assert.deepEqual(await settings(), { next: 'original', kernel: 'ready', default: 'original', work: 'original', demo: 'compat', fixed: 'original', later: 'kernel' });
    await check('restored');
  });
}
