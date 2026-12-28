import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { pillText } from '../src/app/windowText.js';

/**
 * Real-browser E2E simulation + geometric & visual autopsy for the Confirm Pill
 * and Guide Overlay across desktop wide, narrow/touch, light/dark, and zh-CN/en.
 */
const outDir = process.env.WAYMARK_SHOT_DIR || join(process.cwd(), '.wm-test', 'skydive-ui-shots');
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  executablePath: findEngineExecutable('chromium'),
  args: ['--disable-gpu']
});

const pillUrl = new URL('../src/app/shell/confirm-pill.html', import.meta.url).href;
const guideUrl = new URL('../src/app/shell/guide-overlay.html', import.meta.url).href;

async function auditGeometry(page: Page, label: string) {
  const issues = await page.evaluate(() => {
    const errs: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth + 1) errs.push(`horizontal overflow ${root.scrollWidth}>${root.clientWidth}`);
    const card = document.getElementById('pill-card');
    if (!card) return ['missing #pill-card'];
    const cBox = card.getBoundingClientRect();
    if (cBox.width < 200 || cBox.height < 90) errs.push(`collapsed card ${cBox.width}x${cBox.height}`);
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.actions button')];
    for (let i = 0; i < buttons.length; i++) {
      const b = buttons[i];
      const r = b.getBoundingClientRect();
      if (r.width < 40 || r.height < 26) errs.push(`small button ${b.id}: ${r.width}x${r.height}`);
      if (r.height > r.width * 1.5) errs.push(`vertical squeeze ${b.id}: ${r.width}x${r.height}`);
      if (b.scrollWidth > b.clientWidth + 2) errs.push(`clipped text ${b.id}`);
      for (let j = i + 1; j < buttons.length; j++) {
        const o = buttons[j].getBoundingClientRect();
        if (Math.min(r.right, o.right) - Math.max(r.left, o.left) > 1 &&
            Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top) > 1) {
          errs.push(`button overlap ${b.id} & ${buttons[j].id}`);
        }
      }
    }
    return errs;
  });
  assert.deepEqual(issues, [], `Geometry issues in ${label}`);
}

try {
  const scenarios = [
    { name: 'confirm-desktop-dark-zh', width: 392, height: 240, touch: false, theme: 'dark', lang: 'zh-CN', pendingCount: 3, summary: 'click "确认支付 ¥2,668.00"', reasons: ['该表单包含支付或密码字段，且目标位于结账域名 checkout.example.com。'] },
    { name: 'confirm-desktop-light-en', width: 392, height: 240, touch: false, theme: 'light', lang: 'en', pendingCount: 1, summary: 'click "Delete production repository"', reasons: ['Target label "Delete production repository" indicates an irreversible or external-effect action.'] },
    { name: 'confirm-narrow-touch-dark-zh', width: 320, height: 260, touch: true, theme: 'dark', lang: 'zh-CN', pendingCount: 2, summary: 'click "永久删除该账号并清空历史数据"', reasons: ['检测到模态弹窗内的不可逆确认主按钮，操作前需由你手动批准。'] }
  ] as const;

  for (const sc of scenarios) {
    const ctx = await browser.newContext({
      viewport: { width: sc.width, height: sc.height },
      hasTouch: sc.touch,
      isMobile: sc.touch,
      colorScheme: sc.theme
    });
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', e => pageErrors.push(e.message));
    await page.goto(pillUrl);
    await page.evaluate(data => { (window as any).__waymarkConfirmRender(data); }, {
      requestId: `req-${sc.name}`,
      actionKind: 'click',
      summary: sc.summary,
      reasons: sc.reasons,
      url: 'https://checkout.example.com/orders/20261216',
      timeoutMs: 15000,
      pendingCount: sc.pendingCount,
      lang: sc.lang,
      text: pillText(sc.lang),
      theme: sc.theme
    });
    await page.waitForTimeout(150);

    // Safe default focus must be on Deny button AND countdown must actively tick (not prematurely paused!)
    const activeId = await page.evaluate(() => document.activeElement?.id);
    assert.equal(activeId, 'btn-deny', `${sc.name}: default focus must be btn-deny`);
    const initialTimer = await page.locator('#pill-timer').textContent();
    assert.ok(initialTimer && (initialTimer.includes('自动拒绝') || initialTimer.includes('Auto-deny')), `${sc.name}: countdown must tick initially, got ${initialTimer}`);

    await auditGeometry(page, sc.name);
    await page.screenshot({ path: join(outDir, `${sc.name}.png`), omitBackground: false });

    // Verify hover pauses countdown timer
    if (!sc.touch) {
      await page.mouse.move(180, 90);
      await page.waitForTimeout(120);
      const tBefore = await page.locator('#pill-timer').textContent();
      const wBefore = await page.locator('#pill-bar').evaluate(el => (el as HTMLElement).style.width);
      await page.waitForTimeout(550);
      const wAfter = await page.locator('#pill-bar').evaluate(el => (el as HTMLElement).style.width);
      assert.equal(wAfter, wBefore, `${sc.name}: countdown bar should pause on hover`);
      assert.ok(tBefore && (tBefore.includes('暂停') || tBefore.includes('paused')), `${sc.name}: paused label expected, got ${tBefore}`);
    }

    // Verify real click emits local decision event
    const decisionPromise = page.evaluate(() => new Promise<any>(resolve => {
      window.addEventListener('waymark-confirm-local', (e: any) => resolve(e.detail), { once: true });
    }));
    await page.locator('#btn-allow').click();
    const decided = await decisionPromise;
    assert.equal(decided.decision, 'allow');
    assert.deepEqual(pageErrors, [], `${sc.name}: unexpected pageerror`);
    await ctx.close();
  }

  // Guide overlay real render & visual screenshot
  const gCtx = await browser.newContext({ viewport: { width: 1280, height: 760 } });
  const gPage = await gCtx.newPage();
  const gErrors: string[] = [];
  gPage.on('pageerror', e => gErrors.push(e.message));
  await gPage.goto(guideUrl);
  await gPage.evaluate(() => {
    document.body.style.background = '#f8fafc';
    (window as any).__renderGuide([
      { id: 'g1', pageId: 1, shape: 'box', box: { x: 120, y: 140, width: 280, height: 48 }, label: '1. 输入关键词（fast-path 零弹窗）', color: '#22c55e' },
      { id: 'g2', pageId: 1, shape: 'ring', box: { x: 520, y: 260, width: 160, height: 44 }, label: '2. 确认支付按钮（触发 Confirm Pill）', color: '#f59e0b' },
      { id: 'g3', pageId: 1, shape: 'arrow', from: { x: 400, y: 164 }, to: { x: 512, y: 278 }, color: '#0ea5e9' }
    ]);
  });
  await gPage.waitForTimeout(100);
  await gPage.screenshot({ path: join(outDir, 'guide-overlay-desktop.png') });
  assert.deepEqual(gErrors, []);
  await gCtx.close();

  console.log('SKYDIVE_UI_E2E_OK:', outDir);
} finally {
  await browser.close();
}
