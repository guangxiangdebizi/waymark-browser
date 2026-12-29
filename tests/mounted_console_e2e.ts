import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { consoleLook } from './fixtures/consoleLook.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

// A newcomer hangs up a script on the automations page (docs/mounting.md): by its path, by dropping the file and by its
// text, on a phone and on a desktop, in both languages; sees it run, reads why one failed, changes it, and takes it away.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-mounted-console');
mkdirSync(out, { recursive: true });
const folder = mkdtempSync(join(tmpdir(), 'wm-scripts-'));
const h = await waymarkHarness({ '/': '<title>x</title>' });
const problems: string[] = [], look = consoleLook(out, problems);
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const want = (ok: unknown, what: string) => { if (!ok) problems.push(what); };

const SAID = { 'zh-CN': { about: '看三家店的库存，少于 10 件就告诉我。', name: '每天查库存', shop: '店铺网址', low: '3 件快没了', broken: '导出订单', asked: '打个招呼' }, en: { about: 'Looks at three shops and tells of what runs low.', name: 'Stock of the shops', shop: 'Address of the shop', low: '3 items run low', broken: 'Export the orders', asked: 'Say hello' } };
const stock = (said: typeof SAID.en) => `# waymark name: ${said.name}
# waymark about: ${said.about}
# waymark input shop (url, required, --shop): ${said.shop}
# waymark input days (number, --days) = 7
import json, os, time
for i in range(3):
    print(json.dumps({"progress": [i, 3], "now": f"shop {i + 1}"}), flush=True)
    print("looking at shop", i + 1, flush=True)
    time.sleep(1.2)
open(os.path.join(os.environ["WAYMARK_FOLDER"], "stock.csv"), "w").write("item,left\\nshoes,2\\n")
print(json.dumps({"summary": ${JSON.stringify(said.low)}, "rows": [{"item": "shoes", "left": 2, "url": "https://shop.example/shoes"}, {"item": "hat", "left": 4, "url": "https://shop.example/hat"}]}, ensure_ascii=False))
`;

for (const language of ['zh-CN', 'en'] as const) {
  h.config.uiLanguage = language;
  for (const phone of [true, false]) {
    const tag = `${language}-${phone ? 'phone' : 'desktop'}`, said = SAID[language], english = language === 'en';
    const file = join(folder, `stock ${tag}.py`);
    writeFileSync(file, stock(said));
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, isMobile: phone, hasTouch: phone, locale: language });
    await page.addInitScript('globalThis.__name = value => value');
    page.on('pageerror', error => problems.push(`${tag}: ${error.message}`));
    await page.goto(`${h.waymark}/home#/automations`);
    await page.waitForSelector('.rc-drop, .rc-mine');
    if (tag === 'zh-CN-phone') await look(page, `${tag}-empty`, english, phone);
    // By its path, as it is copied on Windows. It is read at once, and says itself what it is.
    await page.locator('[data-rc="add"]').first().click();
    await look(page, `${tag}-source`, english, phone, false);
    await page.locator('[data-source]').evaluate((area: HTMLTextAreaElement, text) => { area.value = text; const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text); area.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true })); }, `"${file}"`);
    await page.waitForSelector('[data-draft="name"]');
    want(await page.inputValue('[data-draft="name"]') === said.name, `${tag}: the name is ${await page.inputValue('[data-draft="name"]')}`);
    await look(page, `${tag}-form`, english, phone, false);
    // Nothing runs while something is missing, and what was typed stays.
    await page.fill('[data-field="days"]', '3');
    await page.locator('.dialog .acts .btn.primary').click();
    await page.waitForSelector('.dialog .pz-fail');
    want(await page.inputValue('[data-field="days"]') === '3', `${tag}: a mistake lost what was typed`);
    await page.fill('[data-field="shop"]', 'https://shop.example');
    await page.locator('.dialog .acts .btn.primary').click();
    await page.waitForSelector('.rc-top .rc-log', { timeout: 20_000 });
    await look(page, `${tag}-running`, english, phone);
    await page.waitForSelector('.rc-top .rc-said', { timeout: 30_000 });
    await look(page, `${tag}-done`, english, phone);
    await page.locator('.rc-top [data-rc="found"]').first().click();
    await page.waitForSelector('.sc-table');
    want(await page.locator('.sc-file').count() === 1, `${tag}: the file it left is not offered`);
    await look(page, `${tag}-result`, english, phone, false);
    const response = await page.request.get(h.waymark + (await page.locator('.sc-file a').first().getAttribute('href')));
    want((await response.text()).startsWith('item,left'), `${tag}: the file is ${(await response.text()).slice(0, 80)}`);
    await page.keyboard.press('Escape');
    await page.locator('.rc-top [data-rc="log"]').first().click();
    await page.waitForSelector('.rc-log-all');
    want((await page.locator('.rc-log-all').innerText()).includes('looking at shop 3'), `${tag}: the log is not all there`);
    await look(page, `${tag}-log`, english, phone, false);
    await page.keyboard.press('Escape');
    // A file that is dropped on the page, which lacks a package.
    await page.locator('.rc').evaluate((root, [name, text]) => { const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File([text], name)); for (const type of ['dragover', 'drop']) root.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true })); }, [`orders ${tag}.py`, `# waymark name: ${said.broken}\nimport no_such_package_here\nname = input()\n`] as const);
    await page.waitForSelector('.rc-notes');
    await look(page, `${tag}-dropped`, english, phone, false);
    await page.locator('.dialog .acts .btn.primary').click();
    await page.waitForSelector('.rc-top .rc-why', { timeout: 20_000 });
    await look(page, `${tag}-failed`, english, phone);
    // Changed, and taken away; the message takes it back.
    const card = page.locator('.rc-mine', { hasText: said.broken });
    await card.locator('[data-rc="more"]').click();
    await look(page, `${tag}-menu`, english, phone, false);
    await page.locator('.menu [data-menu="1"]').click();
    await page.waitForSelector('[data-draft="content"]');
    await page.fill('[data-draft="content"]', 'print("fine now")\n');
    await page.locator('.dialog .acts .btn.primary').click();
    await page.waitForFunction(() => document.querySelector('.rc-top')?.textContent?.includes('fine now'), undefined, { timeout: 20_000 });
    await card.locator('[data-rc="more"]').click();
    await page.locator('.menu button.danger').click();
    await page.locator('.dialog .acts .btn.danger').click();
    await page.waitForFunction(name => ![...document.querySelectorAll('.rc-mine h3')].some(title => title.textContent === name), said.broken);
    await page.locator('#toast button').click();
    await page.waitForFunction(name => [...document.querySelectorAll('.rc-mine h3')].some(title => title.textContent === name), said.broken);
    // An AI brings one: it is seen on Home, its script is read, and it runs once it is allowed.
    const agent = await h.agent('claude-code');
    await agent.call('automations', { action: 'add', script: { name: 'greet.py', content: `# waymark name: ${said.asked}\nprint("${said.asked}")\n` } });
    await agent.close();
    await page.goto(`${h.waymark}/home#/`);
    await page.locator('.hm-row a[href="#/automations"]').click();
    await page.waitForSelector('.rc-proposal');
    await page.locator('.rc-proposal summary').click();
    await look(page, `${tag}-asked`, english, phone);
    await page.locator('.rc-proposal [data-rc="allow"]').click();
    await page.locator('.rc-mine', { hasText: said.asked }).locator('[data-rc="start"]').click();
    await page.waitForFunction(text => document.querySelector('.rc-top .rc-said')?.textContent === text, said.asked, { timeout: 20_000 });
    // By the clock.
    const schedule = page.locator('.rc-mine', { hasText: said.name }).first().locator('[data-rc="schedule"]');
    if (phone) await schedule.tap(); else await schedule.click();
    await page.waitForSelector('.rc-often');
    want(await page.locator('#toast').isHidden(), `${tag}: a previous notification survived opening the schedule`);
    want(await page.locator('.dialog .acts button').evaluateAll(buttons => buttons.length >= 2 && buttons.every(button => {
      const { left, top, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    })), `${tag}: a schedule action is covered`);
    await look(page, `${tag}-schedule`, english, phone, false);
    await page.locator('.dialog .acts .btn.primary').click();
    await page.waitForSelector('.rc-mine .rc-setup');
    await look(page, `${tag}-page`, english, phone);
    for (const { id } of (await h.api('/api/recipes?q=mine.')).body.recipes) await fetch(`${h.waymark}/api/recipes/${id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' });
    await page.close();
  }
}
await browser.close();
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'A script is hung up, run, changed and taken away on every screen');
console.log(out);
await Promise.race([h.close(), new Promise(done => setTimeout(done, 5000))]);
process.exit(problems.length ? 1 : 0);
