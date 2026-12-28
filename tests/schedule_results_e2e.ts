// #211: what schedules returned, in a real browser: the real server, scheduler and console, with modules that return
// what modules return in daily use. Pictures go to WAYMARK_SHOTS, or to a temporary folder.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { breakerFor } from '../src/ecosystem/CircuitBreaker.js';
import { PluginRuntime } from '../src/ecosystem/PluginRuntime.js';
import { excerptOf } from '../src/schedules/results.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

const output = process.env.WAYMARK_SHOTS || mkdtempSync(join(tmpdir(), 'waymark-results-ui-'));
mkdirSync(output, { recursive: true });
console.log(output);
const dir = mkdtempSync(join(tmpdir(), 'wm-211-ui-'));

const longUrl = (n: number) => `https://detail.shop.example/item.htm?id=68123456${n}&skuId=531${n}77&spm=a21n57.1.hoverItem.${n}&utm_source=price-watch&utm_medium=schedule&track=${'abcdef0123456789'.repeat(9)}`;
const remark = '该商品参加平台满减，页面标价与到手价不同；券后价格以结算页为准。监测时段内出现过两次改价，第二次改价后与历史最低价相差不到百分之二，建议结合近三十天曲线判断是否跟价，不要只看当天的数字。';
const rows = (count: number) => Array.from({ length: count }, (_, n) => ({ 商品: `便携蓝牙音箱 ${n + 1} 代${n % 3 ? '' : '（含收纳包与两年延保服务）'}`, 店铺: ['官方旗舰店', '数码专营店', '某某家电自营'][n % 3], 到手价: 129 + n * 3.5, 较昨日: n % 4 ? 0 : -6.5, 链接: longUrl(n), 说明: n % 5 ? '无变化' : remark }));
const attack = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script>';
const markdown = `## 今日要点\n\n- **3 款降价**，最大降幅 6.5 元\n- 竞品 *新增* 两条卖点：\n  - 续航 30 小时\n  - IPX7 防水\n1. 先跟价 \`SKU-5310\`\n2. 再观察两天\n\n> 数据来自公开页面 ${attack}\n\n[竞品页面](${longUrl(1)}) [点我](javascript:window.pwned=3) [x" onmouseover="window.pwned=4](https://e.example/"onmouseover="window.pwned=5)\n![图](https://tracker.example/pixel.gif)\n\n| 平台 | 条数 |\n|---|---:|\n| 平台 A | 12 |\n| 平台 B ${attack} | 9 |\n\n\`\`\`\n${attack}\n\`\`\`\n`;
const report = `<!doctype html><meta charset="utf-8"><title>监价日报</title><style>body{font:16px sans-serif;margin:24px}</style><h1>监价日报</h1><p id="p">17 个商品，3 个降价。</p><script>document.title='pwned';document.getElementById('p').textContent='pwned';fetch('/api/schedules')</script>`;

const s = await accessServer({ access: 'legacy-loopback' });
const browser = await chromium.launch({ channel: process.env.WAYMARK_TEST_CHANNEL || 'chrome', headless: true, args: ['--disable-gpu'] });
try {
  const chart = join(dir, '价格曲线.png'), drawing = await browser.newPage({ viewport: { width: 720, height: 300 } });
  await drawing.setContent(`<body style="margin:0;background:#fff;font:14px sans-serif"><svg width="720" height="300"><polyline fill="none" stroke="#2f6fed" stroke-width="3" points="40,220 140,180 240,190 340,120 440,140 540,90 680,110"/><line x1="40" y1="250" x2="690" y2="250" stroke="#999"/><text x="40" y="280">12-18</text><text x="640" y="280">12-24</text></svg>`);
  await drawing.screenshot({ path: chart });
  await drawing.close();

  const modules: Record<string, string> = {
    'price-watch': `const { writeFileSync } = await import('node:fs'); const { join } = await import('node:path');
      writeFileSync(join(ctx.folder, '监价日报 2026-12-24.html'), ${JSON.stringify(report)});
      writeFileSync(join(ctx.folder, '监价明细.xlsx'), Buffer.alloc(48000));
      return { summary: '17 个商品里 5 个降价，最大降幅 6.5 元；官方旗舰店的 1 代音箱跌到近三十天最低。',
        blocks: [
          { type: 'metrics', items: [{ label: '监测商品', value: 17 }, { label: '降价', value: 5, change: 2 }, { label: '最低到手价', value: 129, unit: '元', change: -6.5 }, { label: '平均价', value: 1157.25, unit: '元' }] },
          { type: 'table', title: '价格明细', rows: ${JSON.stringify(rows(17))} },
          { type: 'markdown', title: '分析', text: ${JSON.stringify(markdown)} },
          { type: 'image', title: '七日曲线', path: ${JSON.stringify(chart)}, alt: '七日价格曲线' },
          { type: 'link', label: '在线表格', url: '${longUrl(9)}' }, { type: 'link', label: '坏链接', url: 'javascript:window.pwned=6' },
          { type: 'file', title: '日报', path: '监价日报 2026-12-24.html' }, { type: 'file', path: '没有生成.pdf' },
          { type: 'heatmap', cells: [1, 2, 3] }
        ] };`,
    'old-rows': `return { rows: ${JSON.stringify(rows(17))} };`,
    broken: `throw new Error('接口返回的价格表是空的：https://api.shop.example/v2/prices?date=2026-12-24&token=redacted 一行也没有，没有写入任何文件。');`,
    big: `return { summary: '一共 20,000 行，完整数据可以导出。', rows: Array.from({ length: 20000 }, (_, n) => ({ n, text: 'x'.repeat(250) })) };`,
    quiet: `return undefined;`
  };
  s.config.ecosystem = { pluginsDir: dir, trustedModules: [] };
  const eco = new PluginRuntime(s.runtime, new ChallengeBroker(s.runtime, s.config, createLocalCapabilities(s.config)), breakerFor(s.audit));
  const names: Record<string, string> = { 'price-watch': '商品监价', 'old-rows': '达人初筛（旧模块，只返回 rows）', broken: '竞品卖点', big: '全量数据', quiet: '安静的模块' };
  const plan = (name: string, more: object) => ({ name, enabled: true, time: '09:00', timezone: 'Asia/Shanghai', days: [1, 2, 3, 4, 5, 6, 7], ...more });
  const ids: Record<string, string> = {};
  for (const [id, body] of Object.entries(modules)) {
    writeFileSync(join(dir, `${id}.mjs`), `export async function run(ctx) { ${body} }\n`);
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, version: '1.0.0', module: `./${id}.mjs` }));
    s.config.ecosystem.trustedModules!.push((await eco.load(id)).module!.sha256);
    ids[id] = (await s.send('/api/schedules', { body: plan(names[id], { module: id }) })).body.id;
    assert.ok(ids[id], id);
    assert.equal((await s.send(`/api/schedules/${ids[id]}/run`, { body: {} })).status, 200);
    for (;;) { const { runs } = (await s.send(`/api/schedules/${ids[id]}/runs`)).body; if (runs[0] && runs[0].status !== 'running') break; await new Promise(done => setTimeout(done, 50)); }
  }
  // A page plan as it is after its visit, and a schedule that is at work again after a good run. The browser here is a pretend one.
  const page = (await s.send('/api/schedules', { body: plan('多平台日报', { url: 'https://news.example/channel/today?from=waymark' }) })).body.id;
  const tasks = s.config.taskDirectory!, store = new ScheduleStore(join(tasks, readdirSync(tasks).find(name => /^schedules-.*\.sqlite$/.test(name))!));
  const text = `今日热榜\n${remark}\n第二条：某品牌发布新款便携音箱，续航 30 小时。${attack}\n`.repeat(3);
  const seen = store.claim(page, Date.now(), true, 60_000)!;
  store.complete(page, seen.run, { status: 'succeeded', message: '452 chars / 9 lines', features: { characters: 452, lines: 9, numbers: 22, sha256: 'x' } as never, excerpt: excerptOf({ title: '今日热榜 - 示例新闻', text }) });
  store.claim(ids['old-rows'], Date.now(), true, 600_000);

  for (const [name, options] of [['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }], ['desktop', { viewport: { width: 1440, height: 900 } }]] as const) for (const language of ['zh-CN', 'en'] as const) {
    assert.equal((await s.send('/api/settings', { body: { uiLanguage: language } })).status, 200);
    const context = await browser.newContext({ ...options, locale: language, acceptDownloads: true }), tab = await context.newPage(), errors: string[] = [], outside: string[] = [];
    await tab.addInitScript('globalThis.__name = value => value'); // esbuild names functions with it
    tab.on('pageerror', error => errors.push(error.message));
    tab.on('request', request => { if (/^https?:/.test(request.url()) && !request.url().startsWith(s.base)) outside.push(request.url()); });
    const shot = async (what: string) => { await fits(tab, `${name} ${language} ${what}`); await tab.screenshot({ path: join(output, `${name}-${language}-${what}.png`), fullPage: what === 'list' || what.startsWith('opened-') }); };
    await tab.goto(`${s.base}/home#/schedules`);
    const line = (id: string) => tab.locator(`.wl-table [data-row="${id}"]`), all = [...Object.values(ids), page];
    await line(all[0]).waitFor();
    assert.equal(await tab.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), name === 'phone');
    const words = language === 'en' ? { none: /The module finished and returned nothing\./, rows: /17 rows returned/, busy: /Running/, before: /Last success/, failed: /Failed/, done: /Done|Completed|Finished/, now: /this minute|min\. ago/ }
      : { none: /模块运行完成，没有返回内容。/, rows: /返回 17 行/, busy: /运行中/, before: /上次成功/, failed: /失败/, done: /已完成/, now: /此刻|分钟/ };

    // Without opening anything: the conclusion, the state and the time of each.
    const told: Array<[string, RegExp, RegExp]> = [[ids['price-watch'], /5 个降价/, words.done], [ids['old-rows'], words.busy, words.busy], [ids.broken, /接口返回的价格表是空的/, words.failed],
      [ids.big, /一共 20,000 行/, words.done], [ids.quiet, words.none, words.done], [page, /今日热榜/, words.done]];
    for (const [id, conclusion, state] of told) {
      const text = await line(id).innerText();
      for (const expected of id === ids['old-rows'] ? [state] : [conclusion, state, words.now]) assert.match(text, expected, id);
      assert.doesNotMatch(text, /<img|onerror/, 'what a site said beyond its first line is not in the list');
    }
    if (language === 'en') for (const id of [ids.quiet]) assert.doesNotMatch((await line(id).innerText()).replace(names.quiet, ''), /\p{Script=Han}/u);
    await shot('list');

    // Opened: all of the last run, without a further step.
    const card = async (id: string) => { await tab.goto(`${s.base}/home#/schedules?open=${id}`); const pane = tab.locator(`.wl-pane[data-of="${id}"]`); await pane.locator('.sc-item').first().waitFor(); return pane; };
    const said = async (id: string) => await (await card(id)).locator('.sc-recent').first().innerText();
    let watch = await card(ids['price-watch']);
    assert.match(await watch.locator('.sc-item').first().innerText(), words.done);
    assert.match(await watch.locator('.sc-summary').innerText(), /5 个降价/);
    assert.equal(await watch.locator('.sc-metrics>div').count(), 4);
    assert.equal(await watch.locator('.sc-table').first().locator('tbody tr').count(), 3);
    assert.equal(await watch.locator('.sc-file').count(), 2, 'the report, and the workbook the module did not mention');
    const picture = watch.locator('.sc-picture img');
    await picture.scrollIntoViewIfNeeded();
    assert.equal(await picture.evaluate(async (img: HTMLImageElement) => { await img.decode(); return img.naturalWidth; }), 720);
    assert.match(await said(page), /今日热榜[\s\S]*该商品参加/);
    assert.match(await said(ids.quiet), words.none);
    assert.match(await said(ids['old-rows']), words.busy);
    const again = await card(ids['old-rows']), earlier = again.locator('.sc-item', { has: tab.locator('.sc-before') });
    assert.match(await earlier.innerText(), words.before);
    assert.match(await earlier.innerText(), words.rows);
    assert.match(await said(ids.broken), /一行也没有，没有写入任何文件/);
    if (language === 'en') for (const id of [ids.quiet, ids.big]) assert.doesNotMatch((await said(id)).replace('一共 20,000 行，完整数据可以导出。', ''), /\p{Script=Han}/u);
    // Each of them fits, whatever it returned.
    for (const [key, id] of [...Object.entries(ids), ['page', page]]) { await card(id); await shot(`opened-${key}`); }

    watch = await card(ids['price-watch']);
    await watch.locator('[data-sc=runs]').click();
    const log = tab.locator('.sc-log');
    await log.waitFor();
    await tab.waitForTimeout(150);
    await shot('log');
    assert.equal(await log.locator('.sc-table').first().locator('tbody tr').count(), 17);
    const heights = await log.locator('.sc-table').first().locator('tbody tr').evaluateAll(all => all.map(row => row.getBoundingClientRect().height));
    if (name === 'desktop') assert.ok(Math.max(...heights) < 64, `a long address or remark does not stretch its row: ${Math.max(...heights)} px`);
    const link = log.locator('.sc-table .sc-url').first();
    assert.deepEqual([await link.getAttribute('href'), await link.getAttribute('target'), await link.getAttribute('rel')], [longUrl(0), '_blank', 'noopener noreferrer nofollow']);
    const long = log.locator('.sc-long').first(), before = (await long.boundingBox())!.height;
    if (name === 'phone') await long.tap(); else { await long.focus(); await tab.keyboard.press('Enter'); }
    assert.ok((await long.boundingBox())!.height > before, 'the whole remark opens in its place');
    // What a site said stays text.
    assert.deepEqual(await log.evaluate(root => ({
      ran: (window as unknown as { pwned?: number }).pwned, scripts: root.querySelectorAll('script').length, foreign: [...root.querySelectorAll('img')].filter(img => !img.src.startsWith(location.origin)).length,
      handlers: [...root.querySelectorAll('*')].filter(item => [...item.attributes].some(({ name }) => name.startsWith('on'))).length,
      schemes: [...new Set([...root.querySelectorAll('a')].map(a => a.protocol))].sort()
    })), { ran: undefined, scripts: 0, foreign: 0, handlers: 0, schemes: ['http:', 'https:'] });
    assert.match(await log.locator('[data-block=heatmap]').innerText(), /"heatmap"/, 'a type nobody knows is shown as it is');
    assert.match(await log.locator('.sc-missing').innerText(), /没有生成\.pdf/);
    for (const [at, what] of [['.sc-md', 'markdown'], ['.sc-file', 'files']] as const) { await log.locator(at).first().scrollIntoViewIfNeeded(); await shot(`log-${what}`); }

    // The report opens by itself, without its scripts and without a way out.
    const [opened] = await Promise.all([context.waitForEvent('page'), log.locator('.sc-file a[target=_blank]').first().click()]);
    await opened.waitForLoadState();
    assert.deepEqual([await opened.title(), await opened.locator('#p').innerText(), await opened.evaluate(() => origin)], ['监价日报', '17 个商品，3 个降价。', 'null']);
    if (language === 'zh-CN') await opened.screenshot({ path: join(output, `${name}-report.png`) });
    await opened.close();
    const [saved] = await Promise.all([tab.waitForEvent('download'), log.locator('.sc-file a[download]').last().click()]);
    assert.deepEqual([saved.suggestedFilename(), readFileSync(await saved.path()).length], ['监价明细.xlsx', 48000]);
    await tab.locator('.dialog .acts .btn').click();

    await (await card(ids['old-rows'])).locator('[data-sc=runs]').click();
    await tab.waitForTimeout(150);
    await shot('old-rows');
    await tab.locator('.dialog .acts .btn').click();

    // Why modules whose time has come have not started. The words are the console's, so the reasons are put in here.
    const reasons = [{ code: 'MODULES_FULL', limit: 3 }, { code: 'LOW_MEMORY', freeMb: 812 }, { code: 'SITE_IN_USE', site: 'detail.shop.example' }, { code: 'SAME_MODULE', schedule: names['price-watch'] }];
    const waits = [ids.quiet, ids.big, ids.broken, page];
    await tab.route(/\/api\/schedules\?preview=1/, async route => { const body = await (await route.fetch()).json(); for (const item of body.items) if (waits.includes(item.id)) item.waiting = reasons[waits.indexOf(item.id)]; await route.fulfill({ json: body }); });
    await tab.goto(`${s.base}/home#/schedules`);
    await tab.reload();
    for (const [index, id] of waits.entries()) {
      const why = [/3/, /800 MB/, /detail\.shop\.example/, new RegExp(names['price-watch'])][index];
      await line(id).filter({ hasText: why }).waitFor();
      if (index === 0) await shot('waiting');
      const text = await (await card(id)).locator('.sc-waiting').innerText();
      assert.match(text, why);
      if (language === 'en' && index < 3) assert.doesNotMatch(text, /\p{Script=Han}/u);
      if (index === 0) {
        assert.ok(await tab.locator('.sc-waiting a').getAttribute('href'), 'and where the number is changed');
        await shot('waiting-opened');
      }
      await tab.goto(`${s.base}/home#/schedules`);
    }

    // The number of modules at once, in the settings.
    await tab.goto(`${s.base}/home#/settings?section=ai`);
    const field = tab.locator('#modules-at-once');
    await field.waitFor();
    await field.fill('0');
    await field.blur();
    assert.equal((await s.send('/api/settings')).body.modulesAtOnce, 3);
    await field.fill('5');
    await field.blur();
    await tab.locator('.toast').waitFor();
    assert.equal((await s.send('/api/settings')).body.modulesAtOnce, 5);
    await field.scrollIntoViewIfNeeded();
    await shot('settings');
    await s.send('/api/settings', { body: { modulesAtOnce: 3 } });
    assert.deepEqual([errors, outside], [[], []]);
    await context.close();
    console.log(`${name} ${language} PASS`);
  }
  store.close();
} finally {
  await browser.close();
  await s.close();
  removeDir(dir);
}

/** Nothing wider than the screen, nothing cut off, and on a phone nothing too small to touch. */
async function fits(tab: Page, where: string): Promise<void> {
  const wrong = await tab.evaluate(() => {
    const found: string[] = [], name = (el: Element) => `${el.tagName.toLowerCase()}.${el.className} "${(el.textContent ?? '').trim().slice(0, 30)}"`;
    if (document.documentElement.scrollWidth > innerWidth + 1) found.push(`page ${document.documentElement.scrollWidth}`);
    const scrolls = (el: Element): boolean => { for (let at = el.parentElement; at; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowX) && at.scrollWidth > at.clientWidth) return true; return false; };
    for (const el of document.querySelectorAll<HTMLElement>('.wl-r,.wl-c,.sc-item *,.sc-waiting,.sc-log *,.setting *')) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || el.closest('thead')) continue;
      if ((box.right > innerWidth + 1 || box.left < -1) && !scrolls(el) && !el.closest('.sc-url,.sc-link')) found.push(`outside: ${name(el)}`);
    }
    if (matchMedia('(pointer:coarse)').matches) for (const el of document.querySelectorAll<HTMLElement>('.sc-item .btn,.sc-log .btn,.sc-url,.sc-link')) {
      const { width, height } = el.getBoundingClientRect();
      if (width && (height < 43.5 || width < 43.5)) found.push(`small: ${name(el)} ${width}x${height}`);
    }
    // What is taller than its box and does not scroll lies over whatever comes next.
    for (const el of document.querySelectorAll<HTMLElement>('.sc-table,.sc-result,.sc-block,.sc-recent,.sc-item,.sc-md')) if (getComputedStyle(el).overflowY === 'visible' && el.scrollHeight > el.clientHeight + 2) found.push(`spills: ${name(el)} ${el.scrollHeight} > ${el.clientHeight}`);
    for (const row of document.querySelectorAll('.wl-r,.sc-row,.sc-file,.sc-metrics')) {
      const cells = [...row.children].map(child => child.getBoundingClientRect()).filter(box => box.width);
      for (const [i, a] of cells.entries()) for (const b of cells.slice(i + 1)) if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) found.push(`overlap: ${name(row)}`);
    }
    return [...new Set(found)].slice(0, 12);
  });
  assert.deepEqual(wrong, [], where);
}
