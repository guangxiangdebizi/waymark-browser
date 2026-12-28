// The tabs page of the console (#209) over a real Waymark with real tasks and pages, on a touch phone and a wide desktop:
// counts, filters, the list that comes before tidying up, and the setting for idle tabs. Nothing may overflow, be cut off or overlap.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium, type Page } from 'playwright-core';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { chromeServer } from './fixtures/chromeServer.js';

const output = process.env.WAYMARK_E2E_SHOTS || resolve('.wm-e2e-shots');
mkdirSync(output, { recursive: true });
const PAGES: Record<string, string> = { '/form': '<title>Reisekosten einreichen</title><textarea id=text></textarea>' };
const TITLES = ['Orders of last week and everything that was returned since then, by region', '每周销售数据汇总与各门店退货原因分析（含上周对比）', 'Inbox', 'Pricing', 'Issue 209', 'レポート', 'Docs', 'Search results for waymark'];
TITLES.forEach((title, n) => { PAGES[`/p${n}`] = `<title>${title}</title><p>${title}</p>`; });
const waymark = await chromeServer(PAGES), s = runtimeStateOf<RuntimeState>(waymark.runtime)!;
const api = async (path: string, body?: unknown) => (await fetch(`${waymark.base}/api/${path}`, { headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'cli' }, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })).json() as Promise<any>;

/** What a day of short tasks leaves: finished ones, one that went quiet, one at work, a form, a page of the person, and pages from before a restart. */
async function fill(): Promise<void> {
  await api('settings', { tidyOnFinish: false });
  const clients = ['claude-code', 'codex', 'cursor'];
  for (let n = 0; n < 14; n++) {
    const client = new Client({ name: clients[n % 3], version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${waymark.base}/mcp`)));
    const call = async (name: string, args: Record<string, unknown>) => { const { content } = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }> }; const text = content.map(item => item.text).join('\n'); return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); };
    await call('name_session', { name: ['Weekly numbers for the board meeting in Hamburg', '整理上周的退货原因', 'Check prices'][n % 3] + ` ${n + 1}` });
    const { id } = await call('tabs', { action: 'new', url: `${waymark.site}/${n === 4 ? 'form' : `p${n % 8}`}` }), taskId = s.tabOwnership.get(id)!.taskId!;
    if (n === 4) await waymark.runtime.livePage(id).evaluate('document.querySelector("#text").value = "3 Belege"');
    if (n < 11) await api(`tasks/${taskId}/stop`, { closeTabs: false });
    else if (n === 11) (s.tasks as unknown as { finish(id: string, status: string): void }).finish(taskId, 'idle');
    const used = Date.now() - [0, 4, 25, 90, 400, 3000][n % 6] * 60_000;
    s.observedAt.set(id, used); s.tabOwnership.get(id)!.lastUsed = used;
    await client.close();
  }
  await runAs(LOCAL_UI_ACTOR, () => waymark.runtime.tabs('new', undefined, `${waymark.site}/p6`));
  for (const n of [1, 2, 3]) s.parked.set(900 + n, { id: 900 + n, url: `https://very-long-subdomain-of-a-shop.example-${n}.com/orders`, title: TITLES[n - 1], profile: 'default', openedBy: { agent: 'codex' }, restored: true });
}

async function layout(page: Page, what: string, touch: boolean): Promise<void> {
  const problems = await page.evaluate(touch => {
    const found: string[] = [], shown = (el: Element) => el.getClientRects().length > 0;
    if (document.documentElement.scrollWidth > innerWidth + 1) found.push(`the page is ${document.documentElement.scrollWidth} px wide in ${innerWidth}`);
    for (const el of document.querySelectorAll('.wl-r,.tb-tidy,.wl-bar,.dialog,.tb-pick label')) {
      const box = el.getBoundingClientRect();
      if (shown(el) && (box.left < -1 || box.right > innerWidth + 1)) found.push(`${el.className} reaches from ${box.left} to ${box.right}`);
    }
    for (const row of document.querySelectorAll('.tb-tidy,.tb-pick label')) {
      const boxes = [...row.children].filter(shown).map(el => el.getBoundingClientRect());
      boxes.forEach((a, i) => boxes.slice(i + 1).forEach(b => { if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) found.push(`parts of ${row.className} overlap: ${row.textContent!.slice(0, 40)}`); }));
      const text = row.querySelector('.txt'); if (text && text.getBoundingClientRect().width < 110) found.push(`${row.className} has ${text.getBoundingClientRect().width} px for its text`);
    }
    if (touch) for (const el of document.querySelectorAll('#view button,#view select,.dialog button,.tb-pick label')) { const box = el.getBoundingClientRect(); if (shown(el) && box.height < 43.5) found.push(`${el.textContent!.trim().slice(0, 20)} is ${box.height} px high`); }
    return found;
  }, touch);
  assert.deepEqual(problems, [], what);
}

const browser = await chromium.launch({ channel: process.env.WAYMARK_TEST_CHANNEL || 'msedge', headless: true });
try {
  await fill();
  for (const [name, lang, viewport, touch, dark] of [['phone', 'zh-CN', { width: 390, height: 844 }, true, false], ['phone-en', 'en', { width: 390, height: 844 }, true, true], ['desktop-de', 'de', { width: 1440, height: 900 }, false, true], ['desktop', 'zh-CN', { width: 1440, height: 900 }, false, false]] as const) {
    await api('settings', { uiLanguage: lang });
    const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, colorScheme: dark ? 'dark' : 'light' }), page = await context.newPage(), errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10_000);
    // tsx names the functions it hands to the page.
    await page.addInitScript('globalThis.__name = value => value');
    assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), touch);
    await page.goto(`${waymark.base}/home#/tabs`);
    await page.locator('.wl-table [data-row]').first().waitFor();
    const counts = async () => await page.evaluate(() => ['loaded', 'suspended', 'waiting'].map(show => Number(document.querySelector(`[data-show=${show}] b`)?.textContent ?? 0)));
    assert.deepEqual(await counts(), [15, 0, 3], name);
    await layout(page, `${name}: list`, touch);
    await page.screenshot({ path: join(output, `tabs-${name}.png`) });
    await page.screenshot({ path: join(output, `tabs-${name}-full.png`), fullPage: true });

    const rows = page.locator('.wl-table [data-row]'), press = (selector: string) => touch ? page.locator(selector).tap() : page.locator(selector).click();
    await press('[data-show="waiting"]');
    assert.equal(await rows.count(), 3);
    await press('[data-show="live"]');
    assert.equal(await rows.count(), 2);
    await press('[data-show="idle"]');
    const idle = await rows.count();
    assert.ok(idle > 0 && idle < 12, String(idle));
    await layout(page, `${name}: filtered`, touch);
    await press('[data-show="all"]');

    // The form with text in it is not closed without a second question; from a phone "go" is the live view.
    await page.locator('.wl-search input').fill('Reisekosten');
    await press('.wl-table [data-open]');
    await press('.wl-pane [data-do=close]');
    await page.locator('#tb-pick label').waitFor();
    assert.equal(await page.locator('#tb-pick label').count(), 1);
    await layout(page, `${name}: a tab that stays`, touch);
    await page.screenshot({ path: join(output, `kept-${name}.png`) });
    await press('.dialog .acts .btn:not(.danger)');
    await page.locator('.wl-pane').waitFor();
    if (touch) { await press('.wl-pane [data-do=go]'); await page.waitForURL(/\/copilot\/\d+\?back=/); await page.goto(`${waymark.base}/home#/tabs`); await rows.first().waitFor(); }
    else { await press('.wl-pane [data-shut]'); await press('[data-clear],[data-show="all"]'); await page.locator('.wl-search input').fill(''); }

    await press('[data-do=tidy]');
    await page.locator('#tb-pick label').first().waitFor();
    // Ten finished and one quiet one; the form is not among them.
    assert.equal(await page.locator('#tb-pick label').count(), 11);
    assert.doesNotMatch((await page.locator('#tb-pick').textContent())!, /Reisekosten/);
    await layout(page, `${name}: before tidying up`, touch);
    await page.screenshot({ path: join(output, `tidy-${name}.png`) });
    if (name !== 'desktop') { await press('.dialog .acts .btn:not(.primary)'); assert.deepEqual(await counts(), [15, 0, 3]); }
    else {
      await page.locator('#tb-pick input').first().uncheck();
      await press('.dialog .btn.primary');
      await page.waitForFunction(() => document.querySelector('[data-show=loaded] b')?.textContent === '5');
      assert.deepEqual(await counts(), [5, 1, 3]);
      await page.screenshot({ path: join(output, 'tabs-after-tidy.png') });
      assert.match((await page.locator('#toast').textContent())!, /9.*1/);
    }

    await page.goto(`${waymark.base}/home#/settings?section=ai`);
    const setting = page.locator('#suspend-idle');
    await setting.scrollIntoViewIfNeeded();
    await setting.selectOption('60');
    await page.waitForFunction(() => !document.querySelector<HTMLElement>('#toast')!.hidden);
    assert.equal((await api('settings')).suspendIdleTabsMinutes, 60);
    await page.screenshot({ path: join(output, `setting-${name}.png`) });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${name}: settings overflow`);
    await api('settings', { suspendIdleTabsMinutes: 0 });
    assert.deepEqual(errors, [], name);
    await context.close();
  }
  console.log(`tabs console e2e passed; screenshots in ${output}`);
} finally { await browser.close(); await waymark.close(); }
process.exit(0);
