import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { sleep, startElectronApp, until } from './fixtures/electronApp.js';
import { ANNA, BEN, signInSite, trustedPrint } from './fixtures/signInSite.js';

/**
 * The desktop app: a sign-in typed in one of its own tabs is kept, an AI uses it, and a person sees and steers it in the
 * console, on a phone and at a desk. `--shots DIR` keeps the pictures.
 */
const at = process.argv.indexOf('--shots'), shots = at > 0 ? process.argv[at + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const site = await signInSite();
process.env.WAYMARK_ELECTRON_ARGS = `${process.env.WAYMARK_ELECTRON_ARGS ?? ''} --ignore-certificate-errors-spki-list=${trustedPrint()}`;
const app = await startElectronApp({ env: { WAYMARK_KEY_BACKEND: 'file' }, config: { uiLanguage: 'zh-CN', capabilities: { keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off' } } });
const browser = await chromium.launch({ executablePath: findEngineExecutable('edge') ?? findEngineExecutable('chrome'), headless: true });
const api = async (path: string, body?: unknown, headers: Record<string, string> = { 'x-waymark-local-settings': 'console' }) => {
  const response = await fetch(app.base + path, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const marked = async (page: number) => Object.values((await app.call('snapshot', { page, detail: 'full' })).refs as Record<string, { ref: string; line: string }>).find(item => item.line.includes('[saved sign-in'));
const type = async (page: Page, { user, secret }: { user: string; secret: string }, go: string) => {
  await page.locator('input[name=email]').click(); await page.keyboard.type(user);
  await page.locator('input[name=password]').click(); await page.keyboard.type(secret);
  await page.locator(go).click();
};
try {
  const tab = await app.call('tabs', { action: 'new', url: site.url + '/classic' }), own = await app.page(url => url.startsWith(site.url));
  await type(own, ANNA, 'button');
  const kept = await until('the sign-in to be kept', async () => { const { accounts } = (await api('/api/sign-ins')).body; return accounts.length === 1 && accounts[0]; });
  assert.deepEqual([kept.account, kept.origin, kept.profile], ['ann***@example.test', site.url, 'default']);
  console.log('PASS a sign-in in a tab of the app is kept');

  // Signed out by the site, and an AI needs it again.
  const out = async () => { const page = await app.page(url => url.startsWith(site.url)); await page.context().clearCookies(); await app.call('navigate', { page: tab.id, action: 'url', url: 'about:blank' }).catch(() => undefined); };
  await out();
  for (const path of ['/spa', '/two']) {
    await app.call('navigate', { page: tab.id, url: site.url + path });
    const button = await marked(tab.id);
    assert.ok(button, `${path} is offered`);
    const done = await app.call('act', { page: tab.id, kind: 'click', ref: button.ref });
    assert.equal(done.signIn?.outcome, 'signed_in', JSON.stringify(done.signIn));
    assert.deepEqual(site.attempts.at(-1), { email: ANNA.user, password: ANNA.secret });
    await out();
  }
  console.log('PASS an AI signs in on a fetch form and on a two-step form');

  // Only a person changes anything: an agent's shell and a bare request are turned away.
  assert.equal((await api('/api/sign-ins', { approval: 'ask' }, {})).status, 403);
  assert.equal((await api('/api/sign-ins', { approval: 'ask' }, { 'x-waymark-local-settings': 'cli', 'x-waymark-agent': 'claude-code' })).status, 403);

  // A second account, so that the list has something to choose from.
  await app.call('navigate', { page: tab.id, url: site.url + '/classic' });
  await type(await app.page(url => url.includes('/classic')), BEN, 'button');
  await until('Ben', async () => (await api('/api/sign-ins')).body.accounts.length === 2);
  await out();

  const views = [
    { name: 'desk', context: { viewport: { width: 1280, height: 860 } } },
    { name: 'phone', context: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } }
  ];
  for (const { name, context } of views) {
    const page = await (await browser.newContext({ ...context, locale: 'zh-CN' })).newPage(), problems: string[] = [];
    page.on('pageerror', error => problems.push(String(error)));
    page.on('console', message => { if (message.type() === 'error') problems.push(message.text()); });
    await page.goto(`${app.base}/home#/sign-ins`);
    const rows = page.locator('.wl.si .wl-table [data-row]'), pane = page.locator('.wl-pane'), settings = () => page.evaluate(() => { location.hash = '#/settings?section=signins'; });
    await rows.first().waitFor();
    assert.equal(await rows.count(), 2);
    const text = await page.locator('#view').innerText();
    assert.equal([ANNA.user, ANNA.secret, BEN.secret].some(value => text.includes(value)), false);
    const wide = await page.evaluate(() => ({ over: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('.wl.si button')].filter(el => (el as HTMLElement).checkVisibility()).map(el => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), text: el.textContent }; }) }));
    assert.ok(wide.over <= 0, `${name}: nothing sticks out sideways (${wide.over})`);
    assert.ok(wide.small.every(box => box.right <= (context.viewport.width) && box.w > 0), JSON.stringify(wide.small));
    if (name === 'phone') assert.ok(wide.small.filter(box => box.text).every(box => box.h >= 44), JSON.stringify(wide.small));
    if (shots) await page.screenshot({ path: join(shots, `signins-${name}.png`), fullPage: true });
    const press = async (locator: ReturnType<Page['locator']>) => name === 'phone' ? await locator.tap() : await locator.click();
    // Use the other account, pause it, take it back.
    await press(rows.filter({ hasNot: page.locator('em') }).locator('[data-open]'));
    await press(pane.locator('[data-do=choose]'));
    await pane.locator('[data-do=choose]').waitFor({ state: 'detached' });
    await press(pane.locator('[data-do=pause]'));
    await pane.locator('[data-do=resume]').waitFor();
    if (shots) await page.screenshot({ path: join(shots, `signins-${name}-paused.png`), fullPage: true });
    await press(pane.locator('[data-do=resume]'));
    await pane.locator('[data-do=pause]').waitFor();
    // Correct its name (#409), and back again.
    const mine = /ann\*/.test(await pane.innerText()) ? ANNA.user : BEN.user;
    for (const [user, shown] of [['dora.fixture@example.test', 'dor***'], [mine, `${mine.slice(0, 3)}***`]]) {
      await press(pane.locator('[data-do=rename]'));
      const form = page.locator('#layer #si-name'), field = form.locator('input');
      await field.waitFor();
      if (shots && user !== mine) await page.screenshot({ path: join(shots, `signins-${name}-rename.png`) });
      await field.fill('   ');
      await press(page.locator('#layer [form=si-name]'));
      await form.locator('[role=alert]').getByText('whole name').waitFor();
      await field.fill(user);
      await press(page.locator('#layer [form=si-name]'));
      await form.waitFor({ state: 'detached' });
      await pane.getByText(shown).first().waitFor();
    }
    // The two refused names, and nothing else so far.
    assert.deepEqual(problems.splice(0).filter(text => !text.includes('status of 400')), [], name);
    await settings();
    await press(page.locator('#signins-ask [data-value=ask]'));
    await page.locator('#signins-ask [data-value=ask][aria-checked=true]').waitFor();
    assert.equal((await api('/api/sign-ins')).body.approval, 'ask');

    // Now every use is a question on this very page.
    await app.call('navigate', { page: tab.id, url: site.url + '/spa' });
    const before = site.attempts.length, button = (await marked(tab.id))!, work = app.tryCall('act', { page: tab.id, kind: 'click', ref: button.ref });
    const panel = page.locator('.confirm-panel');
    await panel.locator('[data-decide=allow]').waitFor();
    const asked = await panel.innerText();
    assert.match(asked, /保存的登录/);
    assert.match(asked, /\*\*\*@example\.test/);
    if (shots) await page.screenshot({ path: join(shots, `signins-${name}-ask.png`) });
    await sleep(300);
    assert.equal(site.attempts.length, before, 'nothing is sent before the answer');
    await press(panel.locator(name === 'phone' ? '[data-decide=deny]' : '[data-decide=allow]'));
    const { ok, value } = await work;
    if (name === 'phone') { assert.equal(ok, false); assert.equal(value.code, 'CONFIRM_DENIED'); assert.equal(site.attempts.length, before); }
    else { assert.equal(value.signIn?.outcome, 'signed_in', JSON.stringify(value)); await out(); }
    await press(page.locator('#signins-ask [data-value=auto]'));
    await page.locator('#signins-ask [data-value=auto][aria-checked=true]').waitFor();
    assert.deepEqual(problems, [], name);
    if (name === 'phone') {
      await page.evaluate(() => { location.hash = '#/sign-ins'; });
      await press(rows.first().locator('[data-open]'));
      await press(pane.locator('[data-do=remove]'));
      if (shots) await page.screenshot({ path: join(shots, 'signins-phone-remove.png') });
      await press(page.locator('#layer .btn.danger'));
      await until('one account left', async () => await rows.count() === 1);
      await settings();
      await press(page.locator('label:has(#signins-use)'));
      await until('switched off', async () => (await api('/api/sign-ins')).body.enabled === false);
      assert.equal(await marked(tab.id), undefined, 'and an AI is offered nothing');
    }
    await page.context().close();
    console.log(`PASS the console on a ${name}`);
  }
  // The desktop window leads there from its menu.
  const shell = await app.shell();
  await shell.click('#more');
  await shell.getByRole('menuitem', { name: '保存的登录' }).waitFor();
  if (shots) await shell.screenshot({ path: join(shots, 'signins-menu.png') });
  await shell.keyboard.press('Escape');
  const uses = app.ledgerFile(event => event.action === 'signin.use');
  assert.equal(JSON.stringify(uses).includes(ANNA.user), false);
  assert.ok(uses.length >= 3);
  console.log('PASS the menu, and a ledger without names');
} finally {
  await browser.close();
  await app.stop();
  site.close();
}
