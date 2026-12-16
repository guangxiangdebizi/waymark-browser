import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';

// node --import tsx tests/login_ui_e2e.ts. The real shell assets run in an empty Chromium profile.
// No vault, Electron bridge, remote origin, personal browser data or persistent credentials.
const output = mkdtempSync(join(tmpdir(), 'waymark-password-window-'));
const browser = await chromium.launch({ headless: true, executablePath: findEngineExecutable('chromium'), args: ['--disable-gpu'] });
const url = new URL('../src/app/shell/login.html', import.meta.url);
const site = { origin: 'https://shop.example', engine: 'chrome', profile: 'work', path: '/login', action: 'https://shop.example/session' };
type Account = { id: string; label: string; selected: boolean };
type Fixture = { enabled: boolean; autoSave: boolean; available: boolean; accounts: Account[]; site?: typeof site };

async function inspect(page: Page, name: string) {
  const errors = await page.evaluate(() => {
    const issues: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) issues.push('horizontal scroll');
    for (const parent of document.querySelectorAll('main,header,fieldset,section,form,li,.actions,dl,label,dialog')) {
      const children = [...parent.children].filter(child => child.getClientRects().length);
      for (const [i, child] of children.entries()) {
        const box = child.getBoundingClientRect();
        if (box.width < 1 || box.height < 1 || child.scrollWidth > child.clientWidth + 1 ||
            child.scrollHeight > child.clientHeight + 1) issues.push('clipping: ' + child.tagName + child.id);
        for (const other of children.slice(i + 1)) {
          const b = other.getBoundingClientRect();
          if (Math.min(box.right, b.right) - Math.max(box.left, b.left) > 1 &&
              Math.min(box.bottom, b.bottom) - Math.max(box.top, b.top) > 1) issues.push('overlap: ' + parent.tagName + parent.id);
        }
        if (child.matches('button') && box.width < 42 && matchMedia('(pointer: coarse)').matches) issues.push('narrow button');
        if (child.matches('button') && box.height < 44 && matchMedia('(pointer: coarse)').matches) issues.push('short button');
        if (child.matches('button,h1,h2,li bdi') && box.height > box.width * 1.5) issues.push('compressed label');
      }
    }
    return issues;
  });
  assert.deepEqual(errors, [], name);
  assert.equal(await page.locator('#secret').inputValue(), '');
  assert.equal(await page.locator('#user').inputValue(), '');
  await page.screenshot({ path: join(output, name + '.png'), fullPage: !await page.locator('dialog').isVisible() });
}

async function exercise(name: string, width: number, height: number, touch: boolean, lang: string) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch, colorScheme: touch ? 'dark' : 'light' });
  const issues: string[] = [];
  page.on('pageerror', () => issues.push('page error'));
  page.on('console', message => { if (message.type() === 'error') issues.push('console error'); });
  await page.route(/^https?:/, route => { issues.push('unexpected network'); return route.abort(); });
  const state: Fixture = { enabled: true, autoSave: true, available: true, accounts: [] };
  let submissions = 0, uses = 0, closed = false, changedPassword = false;
  const confirmations: string[] = [];
  let reject = false;
  await page.exposeFunction('testBridge', (message: Record<string, unknown>) => {
    if (reject) throw new Error('fixture-error-never-display');
    let status;
    switch (message.op) {
      case 'state': break;
      case 'close': closed = true; break;
      case 'settings': {
        for (const key of ['enabled', 'autoSave'] as const) {
          if (typeof message[key] === 'boolean') state[key] = message[key];
        }
        break;
      }
      case 'signin': {
        submissions++;
        if (!message.secret || !message.user || !state.enabled || !state.site) issues.push('invalid sign-in request');
        if (!message.remember) {
          if (message.label) issues.push('unexpected label');
          status = 'unverified';
          break;
        }
        if (changedPassword) return { ...state, site: undefined, accounts: [], status: 'confirmUpdate' };
        for (const account of state.accounts) account.selected = false;
        state.accounts.push({ id: randomUUID(), label: String(message.label), selected: !state.accounts.length });
        status = 'saved';
        break;
      }
      case 'select':
        for (const account of state.accounts) account.selected = account.id === message.id;
        break;
      case 'remove': state.accounts = state.accounts.filter(account => account.id !== message.id); break;
      case 'use': uses++; status = 'submitted'; break;
      case 'confirmUpdate':
      case 'discard':
        if (Object.keys(message).length !== 1) issues.push('unexpected confirmation fields');
        confirmations.push(message.op);
        return { ...state, site: undefined, accounts: [], status: message.op === 'confirmUpdate' ? 'saved' : undefined };
      default: issues.push('unexpected bridge action');
    }
    return { ...state, status };
  });
  await page.addInitScript(`window.waymarkLogin = { run: window.testBridge, onChange: fn => window.refresh = fn,
    close: () => window.testBridge({ op:'close' }) };`);
  await page.goto(url.href + '?lang=' + lang);
  const ready = () => page.waitForSelector('#controls:enabled');
  const refresh = async () => { await page.evaluate('window.refresh()'); await ready(); };
  const shot = async (phase: string) => { await ready(); await inspect(page, name + '-' + phase); };
  const click = async (selector: string) => {
    const button = page.locator(selector).first();
    if (touch) await button.tap(); else await button.click();
    await ready();
  };
  const details = async (label?: string) => {
    await page.locator('#user').fill(randomUUID());
    await page.locator('#secret').fill(randomUUID());
    if (label) await page.locator('#label').fill(label);
  };
  await ready();
  assert.equal(await page.evaluate("matchMedia('(pointer: coarse) and (hover: none)').matches"), touch);
  assert.equal(await page.evaluate("matchMedia('(pointer: fine) and (hover: hover)').matches"), !touch);
  assert.equal(await page.locator('h1').textContent(), lang === 'zh-CN' ? '密码本' : 'Password manager');
  assert.equal(await page.locator('#target').isVisible(), false);
  await shot('visitor');
  await click('#enabled');
  assert.equal(state.enabled, false);
  await shot('off');
  await click('#enabled');
  state.site = site;
  await refresh();
  assert.equal(await page.locator('#remember').isChecked(), true);
  await shot('first');
  await click('#autoSave');
  assert.equal(await page.locator('#remember').isChecked(), false);
  await details();
  await click('#signin');
  assert.equal(submissions, 1);
  assert.equal(state.accounts.length, 0);
  await shot('unverified');
  await click('#remember');
  await details('Primary');
  await click('#signin');
  assert.equal(state.accounts.length, 1);
  assert.equal(state.autoSave, false);
  await shot('saved');
  await click('[data-op=use]');
  assert.equal(uses, 1);
  await click('#add');
  await details();
  await click('#cancel');
  assert.equal(await page.locator('#secret').inputValue(), '');
  await click('#autoSave');
  await click('#add');
  await details('North team');
  await click('#signin');
  assert.equal(submissions, 3);
  assert.equal(await page.locator('[data-op=use]').count(), 0);
  await shot('multiple');
  await click('li:last-child [data-op=select]');
  await shot('choose');
  await click('#confirm');
  assert.equal(state.accounts[1].selected, true);
  await click('[data-op=pause]');
  await shot('pause');
  await click('#back');
  assert.equal(state.accounts[1].selected, true);
  await click('[data-op=pause]');
  await click('#confirm');
  assert.equal(state.accounts.some(a => a.selected), false);
  await click('[data-op=remove]');
  await shot('remove');
  await click('#confirm');
  assert.equal(state.accounts.length, 1);
  changedPassword = true;
  for (const decision of ['cancel', 'escape', 'confirm']) {
    await refresh();
    await click('#add');
    await details('North team');
    await click('#signin');
    assert.equal(await page.locator('#target').isVisible(), false);
    assert.equal(await page.locator('#subject').textContent(), [site.origin, site.engine, site.profile].join(' · '));
    assert.equal(await page.locator('#back').evaluate(node => node === document.activeElement), true);
    if (decision === 'cancel') { await shot('update'); await click('#back'); }
    if (decision === 'escape') { await page.keyboard.press('Escape'); await ready(); }
    if (decision === 'confirm') { await click('#confirm'); await shot('updated'); }
    assert.equal(await page.locator('dialog').isVisible(), false);
  }
  assert.deepEqual(confirmations, ['discard', 'discard', 'confirmUpdate']);
  changedPassword = false;
  state.site = { ...site, profile: 'w'.repeat(60), path: '/path/' + 'a'.repeat(70) };
  state.accounts[0].label = '<svg onload=alert(0)>' + 'a'.repeat(40);
  await refresh();
  assert.equal(await page.locator('#accounts svg').count(), 0);
  await shot('long');
  await click('#add');
  await details('Discard');
  state.enabled = false;
  await refresh();
  assert.equal(await page.locator('#target').isVisible(), false);
  assert.equal(await page.locator('#user').inputValue(), '');
  assert.equal(await page.locator('#secret').inputValue(), '');
  state.enabled = true;
  state.available = false;
  await refresh();
  await shot('locked');
  reject = true;
  await page.evaluate('window.refresh()');
  await page.waitForSelector('#status[data-warn]:visible');
  assert.equal((await page.locator('body').innerText()).includes('fixture-error-never-display'), false);
  assert.equal(await page.locator('#enabled').isDisabled(), true);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  reject = false;
  await refresh();
  await click('#close');
  assert.equal(closed, true);
  assert.deepEqual(issues, []);
  await page.close();
}

try {
  console.log('UI screenshots:', output);
  await exercise('window', 480, 700, false, 'zh-CN');
  await exercise('touch', 360, 780, true, 'zh-CN');
  await exercise('wide', 1300, 850, false, 'en');
  console.log('Password manager: desktop window, touch and wide desktop passed.');
} finally {
  await browser.close();
}
