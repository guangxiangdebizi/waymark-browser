import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { startModelServer } from './fixtures/modelServer.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

// Only the provider is scripted. The browser, HTTP service, MCP client and server, approvals, recipes and schedules are real.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-assistant-linked');
mkdirSync(out, { recursive: true });
const problems: string[] = [], look = consoleLook(out, problems);
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const previous = process.env.WAYMARK_KEY_BACKEND;
process.env.WAYMARK_KEY_BACKEND = 'file';
try {
  for (const touch of [true, false]) {
    const width = touch ? 390 : 1440, height = touch ? 844 : 900;
    const h = await waymarkHarness({ '/': '<title>shop</title>', '/account': '<title>My shop</title><button onclick="document.title=\'gone\'">Delete account</button>' }, config => { config.uiLanguage = 'zh-CN'; });
    const provider = await startModelServer(), key = provider.key = 'sk-' + randomUUID();
    const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch, locale: 'zh-CN' });
    const shot = (name: string) => look(page, `linked-${width}-${name}`, false, touch, false);
    page.setDefaultTimeout(18_000);
    const press = (selector: string) => touch ? page.locator(selector).first().tap() : page.locator(selector).first().click();
    const send = async (text: string) => {
      await page.fill('.as-write textarea', text);
      await press('.as-write button[type=submit]:enabled');
    };
    const review = async (choice: string, name: string) => {
      const target = `.as-ask .cf-acts:not([aria-disabled]) [data-as=${choice}]`;
      await page.waitForSelector(target);
      await shot(name);
      await press(target);
      await page.waitForSelector('.as-ask', { state: 'hidden' });
    };
    const get = async (path: string) => {
      const response = await page.request.get(h.waymark + '/api/' + path);
      assert.equal(response.status(), 200);
      const raw = await response.text();
      assert.ok(!raw.includes(key), 'credential returned in ' + path);
      return JSON.parse(raw);
    };
    try {
      await page.addInitScript('globalThis.__name = value => value');
      page.on('pageerror', e => problems.push(String(e.stack)));
      page.on('response', response => { if (response.status() >= 400) problems.push(response.status() + ' ' + new URL(response.url()).pathname); });
      await page.goto(h.waymark + '/home');
      await press('.as-open');
      await page.fill('[data-as=paste]', JSON.stringify({ baseUrl: provider.url + '/v1', apiKey: key, model: 'stand-in' }));
      await page.waitForSelector('[data-as=connect]');
      assert.equal(provider.asked.length, 0);
      assert.ok(!(await page.content()).includes(key));
      provider.next({ calls: [{ name: 'waymark_ping', input: { word: 'ping' } }] });
      await press('[data-as=connect]');
      await page.waitForSelector('.as-write textarea');
      assert.equal(provider.asked.length, 1);
      const script = { name: 'stock.mjs', content: 'console.log(JSON.stringify({ rows: [{ item: "Cup", stock: 12 }] }));' };
      provider.next({ calls: [{ name: 'automations', input: { action: 'add', script } }] }, { text: '请先查看脚本。' }, { text: '已添加库存表。' });
      await send('帮我添加一个输出库存表的脚本。');
      await page.waitForSelector('.as-ask summary');
      await page.reload();
      await press('.as-ask summary');
      await page.waitForSelector('.hm-row [data-f=install]');
      assert.equal(await page.locator('.as-ask pre').textContent(), script.content);
      const own = async () => (await get('recipes')).recipes.filter((r: { mounted?: unknown }) => r.mounted);
      assert.equal((await own()).length, 0);
      await review('allow', 'script');
      await page.locator('.as-log').getByText('已添加库存表。', { exact: true }).waitFor();
      await page.waitForSelector('.hm-row [data-f=install]', { state: 'detached', timeout: 5000 });
      assert.equal(await page.locator('.as-log .as-decided.allowed').count(), 1);
      const installed = await own();
      assert.equal(installed.length, 1);
      assert.ok(provider.asked[1].tools.includes('automations'));
      for (const approve of [false, true]) {
        const when = approve ? '每天 08:00' : '每天 07:00', message = approve ? '已设为每天八点。' : '没有添加定时任务。';
        provider.next({ calls: [{ name: 'automations', input: { action: 'schedule', id: installed[0].id, when } }] }, { text: message });
        await send(approve ? '每天早上八点运行。' : '每天早上七点运行。');
        await page.waitForSelector('.as-ask');
        assert.ok((await page.locator('.as-ask .as-fields').innerText()).includes(when));
        assert.equal((await get('schedules')).items.length, 0);
        await review(approve ? 'allow' : 'refuse', approve ? 'schedule' : 'refuse');
        await page.locator('.as-log').getByText(message, { exact: true }).waitFor();
        const schedules = (await get('schedules')).items;
        assert.equal(schedules.length, Number(approve));
        if (approve) {
          assert.equal(schedules[0].recipe.id, installed[0].id);
          assert.equal(schedules[0].time, '08:00');
          await page.waitForSelector('.as-log [data-thing=schedule] .as-row');
          await shot('done');
        }
      }
      // A ref says nothing to a person: the card names what it stands for, and where.
      provider.next({ calls: [{ name: 'tabs', input: { action: 'new', url: h.base + '/account' } }] }, { calls: [{ name: 'snapshot' }] });
      provider.think(({ results }) => {
        const ref = /\[ref=(e\d+)\] button \\?"Delete account/.exec(results.at(-1) ?? '')?.[1];
        return ref ? { calls: [{ name: 'act', input: { kind: 'click', ref } }] } : { text: '没有删除。' };
      });
      await send('把我的商店账号删掉。');
      await review('allow', 'open');
      await page.waitForSelector('.as-ask .as-fields');
      assert.match(await page.locator('.as-ask .as-fields').innerText(), /My shop http/);
      await review('allow', 'look');
      await page.waitForSelector('.as-ask .as-fields');
      assert.equal(await page.locator('.as-ask h3').innerText(), '点“Delete account”');
      assert.match(await page.locator('.as-ask .rc-more').first().evaluate(box => box.textContent!), /targete\d+ = button "Delete account"/, 'and the call as it goes out is there to be read');
      await review('refuse', 'press');
      await page.locator('.as-log').getByText('没有删除。', { exact: true }).waitFor();
      const requests = provider.asked.length;
      await press('[data-as=model-menu]');
      await press('[role=menuitem]:has-text("换一个模型")');
      await page.waitForSelector('[data-as=model]');
      await page.waitForSelector('.as-page [role=status]', { state: 'hidden' });
      assert.equal(provider.asked.length, requests, 'a cold model chooser must not ask the model a question');
      await shot('models');
      await press('[data-as=back]');
      await press('[data-as=model-menu]');
      await press('[role=menuitem]:has-text("管理接上的模型")');
      await press('[data-as=connection-menu]');
      await press('[role=menuitem]:has-text("修改")');
      await page.fill('.as-page [data-field=name]', 'Renamed');
      await shot('edit');
      const edits: string[] = [];
      page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/assistant/connections')) edits.push(req.method()); });
      provider.next({ calls: [{ name: 'waymark_ping', input: { word: 'ping' } }] });
      await press('[data-as=save-connection]');
      await page.locator('.as-connections').getByText('Renamed', { exact: true }).waitFor();
      assert.deepEqual(edits, ['POST'], 'the verified edit is one operation, without a separate write before the test');
      assert.equal(provider.asked.length, requests + 1);
      assert.equal((await get('assistant')).connections.length, 1);
      assert.equal(await page.evaluate(k => JSON.stringify([localStorage, sessionStorage]).includes(k), key), false);
      console.log('Assistant connected, approved, refused and scheduled:', width);
    } catch (error) {
      await page.screenshot({ path: join(out, `linked-${width}-failed.png`) });
      console.error(problems, 'provider requests', provider.asked.length);
      throw error;
    } finally {
      await page.close();
      await h.close();
      await provider.close();
    }
  }
} finally {
  if (previous === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = previous;
  await browser.close();
}
assert.deepEqual(problems, []);
