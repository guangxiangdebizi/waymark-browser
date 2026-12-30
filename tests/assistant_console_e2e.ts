import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { assistantStandIn, type Story } from './fixtures/assistantStandIn.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-assistant-console');
mkdirSync(out, { recursive: true });
const problems: string[] = [], look = consoleLook(out, problems);
const h = await waymarkHarness({ '/': '<title>shop</title>' });
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const reasons = ['NO_CONNECTION', 'CONNECTION_GONE', 'KEY_REFUSED', 'NO_CREDIT', 'TOO_FAST', 'MODEL_GONE', 'NO_TOOLS', 'TOO_LONG', 'TOO_SMALL', 'NOT_REACHED', 'PROVIDER_DOWN', 'ANSWER_BROKEN', 'DECLINED', 'WENT_ROUND', 'RESTARTED', 'WRONG_ADDRESS', 'NOT_SERVED_HERE', 'NOT_TAKEN'];
const stories: [RegExp, Story][] = [
  [/^Check|^查/, async tell => {
    const zh = tell.words.startsWith('查');
    await tell.call('navigate', null, { site: 'shop.example' });
    await tell.call('read', null, { site: 'shop.example', count: 2 }, { things: [{ what: 'table', columns: zh ? ['商品', '价格'] : ['Item', 'Price'], rows: [[zh ? '茶杯' : 'Cup', 12], [zh ? '咖啡' : 'Coffee', 18]], total: 2 }] });
    await tell.call('automations', 'add', { name: 'prices.py' });
    const decision = await tell.ask({ what: 'script', title: zh ? '检查价格' : 'Check prices', says: 'prices.py', shows: { what: 'script', name: 'prices.py', language: 'python', text: 'print("example")' } });
    await tell.say(decision === 'allowed' ? '**OK**' : 'No changes.');
  }],
  [/^Hold$/, async tell => { await tell.wait(60_000); }],
  [/^again:/, async tell => { await tell.say('Resumed.'); }],
  [/^Problem /, async tell => { tell.trouble(tell.words.slice(8), tell.words, [{ do: 'again' }]); }]
];
try {
  for (const language of ['zh-CN', 'en'] as const) for (const width of [390, 1024, 1440]) {
    const tag = `assistant-${language}-${width}`, touch = width === 390, english = language === 'en';
    if (process.argv.length > 2 && !process.argv.slice(2).some(arg => tag.includes(arg))) continue;
    h.config.uiLanguage = language;
    const server = await assistantStandIn(h.waymark, stories, language);
    const page = await browser.newPage({ viewport: { width, height: touch ? 844 : 900 }, isMobile: touch, hasTouch: touch, locale: language });
    page.setDefaultTimeout(12_000);
    const shot = async (name: string) => look(page, `${tag}-${name}`, english, touch, false);
    const press = async (selector: string) => touch ? page.locator(selector).first().tap() : page.locator(selector).first().click();
    const send = async (text: string) => {
      await page.fill('.as-write textarea', text);
      await press('.as-write button[type=submit]:enabled');
    };
    try {
      await page.addInitScript('globalThis.__name = value => value');
      page.on('pageerror', error => problems.push(`${tag}: ${error.stack}`));
      page.on('response', response => { if (response.status() >= 400) problems.push(`${tag}: ${response.status()} ${response.url()}`); });
      await page.goto(server.url + '/home');
      assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), touch);
      await page.waitForSelector('.as-open');
      if (touch) await press('.as-open'); else await page.keyboard.press('Control+j');
      const paste = page.locator('[data-as=paste]');
      await paste.waitFor();
      await shot('setup');
      const fixture = 'sk-' + 'abcdef1234567890'.repeat(2);
      await paste.fill('DEEPSEEK_API_KEY=' + fixture);
      await page.waitForSelector('[data-as=connect]');
      assert.ok(!(await page.content()).includes(fixture));
      await shot('recognised');
      await press('[data-as=connect]');
      await page.waitForSelector('.as-write textarea');
      await shot('new');
      for (const decision of ['allow', 'refuse']) {
        await send(english ? 'Check prices every morning at 8' : '查一下这两家店的价格，每早 8 点更新');
        await page.waitForSelector('.as-ask');
        if (decision === 'allow') {
          await page.reload();
          await page.waitForSelector('.as-ask');
          assert.equal(server.state.said.length, 1);
          await press('.as-ask summary');
          await page.waitForSelector('.cf-acts:not([aria-disabled]) [data-as=allow]');
          assert.ok(await page.evaluate(() => document.querySelector('.as-ask .cf-acts')!.getBoundingClientRect().bottom <= document.querySelector('.as-foot')!.getBoundingClientRect().top + 1));
          await shot('approve');
        }
        await press(`.cf-acts:not([aria-disabled]) [data-as=${decision}]`);
        await page.waitForSelector('.as-decided.' + (decision === 'allow' ? 'allowed' : 'refused'));
        await page.getByText(decision === 'allow' ? 'OK' : 'No changes.', { exact: true }).first().waitFor();
      }
      await shot('result');
      await send('Hold');
      await press('[data-as=stop]');
      await page.waitForSelector('[data-as=stop]', { state: 'hidden' });
      if (width === 1440) {
        for (const reason of reasons) {
          await send('Problem ' + reason);
          await page.locator('section.as-trouble', { hasText: 'Problem ' + reason }).waitFor();
        }
        await press('section.as-trouble [data-do=again]');
        await page.locator('.as-log').getByText('Resumed.', { exact: true }).waitFor();
      }
      await press('[data-as=list]');
      await page.fill('[data-as=list-search]', english ? 'prices' : '价格');
      await press('[data-as=open]');
      await press('[data-as=close]');
      await page.waitForSelector('#dock', { state: 'hidden' });
      assert.equal(await page.evaluate(() => document.querySelector('#main')!.hasAttribute('inert')), false);
      console.log(tag, 'ok');
    } catch (error) {
      await page.screenshot({ path: join(out, tag + '-failed.png') });
      console.log(problems);
      throw error;
    } finally {
      await page.close();
      await server.close();
    }
  }
} finally {
  await browser.close();
  await h.close();
}
assert.deepEqual(problems, []);
