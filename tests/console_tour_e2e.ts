import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { createRequire } from 'node:module';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { sharedSite } from './fixtures/sharedSite.js';
import { eventually, waymarkHarness } from './fixtures/waymarkServer.js';

// Every page of the console with a real amount of data, on a phone and on a desktop, in both languages: nothing runs
// out of the window, nothing a finger has to hit is too small, no script fails, and in English no Chinese is left.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-console-tour');
mkdirSync(out, { recursive: true });
const { site } = sharedSite();
const h = await waymarkHarness(site, config => { config.safety = { ...config.safety, mode: 'review-writes' } as never; });
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const { languages: languageNames } = createRequire(import.meta.url)('../src/app/shell/i18n.cjs') as { languages: Record<string, string> };
const problems: string[] = [];

const writer = await h.agent('claude-code'), shopper = await h.agent('codex');
await writer.call('name_session', { name: 'Weekly report for the Hamburg office' });
await shopper.call('name_session', { name: 'Restock printer paper' });
const made = async (name: string, group?: string, label?: string) => {
  const { status, body } = await h.api('/api/profiles', { name, ...(group ? { group } : {}) });
  assert.ok(status < 300, `${name}: ${JSON.stringify(body)}`);
  if (label) await writer.call('profiles', { action: 'configure', profile: name, label });
};
for (const [name, group, label] of [['shop-de', 'Stores', 'Shop Germany'], ['shop-fr', 'Stores', 'Shop France'], ['shop-with-a-rather-long-name', 'Stores'], ['press', 'Media', 'Press office'], ['research'], ['old-shop']] as const) await made(name, group, label);
await writer.call('profiles', { action: 'delete', profile: 'old-shop' });
await writer.call('profiles', { action: 'remember', profile: 'press', memory: { facts: { workspace: 'Drafts are in the folder Q4' }, notes: 'Ask before publishing.' } });
for (const [name, time, url] of [['Stock levels', '08:30', '/basket'], ['New posts', '12:00', '/posts'], ['Front page, every morning before the meeting', '07:15', '/']]) {
  const made = await writer.call('schedules', { action: 'create', plan: { name, enabled: true, url: h.base + url, time, timezone: 'Europe/Berlin', days: [1, 2, 3, 4, 5] } });
  assert.ok(made.ok, made.text);
}
await writer.call('tabs', { action: 'new', url: `${h.base}/enter` });
const draft = (await writer.call('tabs', { action: 'new', url: `${h.base}/new` })).data.id, basket = (await shopper.call('tabs', { action: 'new', url: `${h.base}/basket` })).data.id;
await writer.call('act', { page: draft, kind: 'fill', name: 'Text', value: 'We open on Sunday. Please bring your own cups, and tell your neighbours.' });
await shopper.call('download', { action: 'table', title: 'Stock levels', rows: [{ item: 'Printer paper', left: 3 }], format: 'xlsx' });
await shopper.call('tabs', { action: 'claim', page: basket, object: 'basket', covers: ['/basket*', '/checkout'] });
const asked = writer.call('act', { page: draft, kind: 'click', name: 'Publish' }).catch(() => undefined);
await eventually(async () => ((await h.api('/api/safety/pending')).body?.pending ?? (await h.api('/api/safety/pending')).body?.items ?? []).length, 'the question before publishing', 15_000);

async function look(page: Page, name: string, english: boolean, phone: boolean) {
  await page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
  // Each language is named in its own words, so that somebody finds it who reads no other.
  const seen = await page.evaluate(({ phone, languages }) => {
    const shown = (el: Element) => (el as HTMLElement).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const out = [...document.querySelectorAll('body *')].filter(el => {
      if (!shown(el) || el.closest('pre,.sr-only,svg')) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.right <= innerWidth + 1) return false;
      for (let up = el.parentElement; up; up = up.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(up).overflowX) && up !== document.body && up !== document.documentElement) return false;
      return true;
    }).map(el => `${el.localName}.${el.className}`);
    const small = !phone ? [] : [...document.querySelectorAll('button,select,input:not([type=checkbox]):not([type=radio]),a.btn,summary')].filter(shown).map(el => ({ el, r: el.getBoundingClientRect() })).filter(({ r }) => r.width && (r.height < 43.5 || r.width < 43.5)).map(({ el, r }) => `${el.localName}.${el.className} "${(el.textContent ?? '').trim().slice(0, 24)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    return { wide: document.documentElement.scrollWidth > innerWidth + 1, out: [...new Set(out)].slice(0, 5), small: [...new Set(small)].slice(0, 12), text: document.body.innerText.split('\n').filter(line => !languages.includes(line.trim())).join('\n') };
  }, { phone, languages: Object.values(languageNames) });
  if (seen.wide || seen.out.length) problems.push(`${name}: runs out of the window: ${seen.out.join(', ')}`);
  if (seen.small.length) problems.push(`${name}: too small for a finger: ${seen.small.join('; ')}`);
  if (english && /[\u4e00-\u9fff]/.test(seen.text)) problems.push(`${name}: Chinese in English: ${seen.text.split('\n').filter(line => /[\u4e00-\u9fff]/.test(line)).slice(0, 4).join(' | ')}`);
}

const pages = ['', 'schedules', 'capabilities', 'network', 'proxies', 'rules', 'sign-ins', 'tabs', 'downloads', 'automations', 'insights', 'history', 'skills', 'agents', 'settings', ...['general', 'asking', 'tabs', 'acting', 'signins', 'storage', 'help', 'ai'].map(section => `settings?section=${section}`)];
for (const language of ['zh-CN', 'en'] as const) {
  h.config.uiLanguage = language;
  for (const phone of [true, false]) {
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language });
    await page.addInitScript('globalThis.__name = value => value');
    page.on('pageerror', error => problems.push(`${language} ${phone ? 'phone' : 'desktop'}: ${error.message}`));
    await page.goto(`${h.waymark}/home`);
    for (const at of pages) {
      await page.evaluate(hash => { location.hash = hash; }, `#/${at}`);
      await page.waitForTimeout(900);
      await look(page, `${language}-${phone ? 'phone' : 'desktop'}-${(at || 'home').replace(/\W+/g, '-')}`, language === 'en', phone);
    }
    await page.close();
  }
}
const waiting = (await h.api('/api/safety/pending')).body;
console.log(`waiting: ${JSON.stringify(waiting).slice(0, 200)}`);
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'Every page fits');
console.log(out);
void asked;
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
process.exit(problems.length ? 1 : 0);
