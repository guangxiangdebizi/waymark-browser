// Exercise the real console SPA and assets. Only network responses are fixtures.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { consoleHtml } from '../src/web/console.js';
import type { Job } from '../src/schedules/plan.js';
import { PlanInput } from '../src/schedules/planInput.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { shellAsset } from './fixtures/shellAsset.js';

const output = mkdtempSync(join(tmpdir(), 'waymark-schedule-ui-'));
console.log(output);
const browser = await chromium.launch({ channel: process.env.WAYMARK_TEST_CHANNEL || 'chrome', headless: true, args: ['--disable-gpu'] });
try {
  for (const mobile of [true, false]) {
    const viewport = mobile ? { width: 375, height: 812 } : { width: 1366, height: 850 };
    const timezoneId = mobile ? 'Asia/Kathmandu' : 'America/New_York';
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, timezoneId });
    page.setDefaultTimeout(3500);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const planId = 'example';
    const store = new ScheduleStore(join(output, mobile ? 'm.sqlite' : 'd.sqlite'));
    const input = new PlanInput(store, () => Date.parse('2026-12-28T01:00:00Z'), () => timezoneId);
    let item: Job | undefined, binned: Job | undefined, agentReady = false, modules: Array<{ id: string; description: string; trusted: boolean }> | undefined;
    let moduleRuns: unknown[] = [];
    const run = { run: '97f49fbe-1909-4c8c-ac04-c0d68c26813f', review: '', at: new Date(2026, 11, 16).toISOString(), status: 'succeeded', message: 'OK',
      features: { characters: 280, lines: 12, numbers: 5,
        metadata: { type: 'VideoObject', views: 150, likes: 9, comments: 0, published: '2026-12-14', duration: 'PT1M3S' } },
      change: { since: new Date(2026, 11, 15).toISOString(), elapsedMs: 86400000, delta: { views: 18, likes: -1 } },
      analysis: '<img src=x onerror=alert(42)> 12 records',
      windows: [7, 30, 90].map(days => ({ days, samples: 2, distinct: 1, deltaCharacters: 12 })) };
    let hasRun = false;
    let contentType = 'VideoObject';
    const metadata = () => ({
      ...run, analysis: undefined,
      features: { ...run.features, metadata: { type: contentType, plays: 181, downloads: 0, reviews: 14, ratings: 91 } },
      change: { ...run.change, delta: { plays: 7, downloads: 0, ratings: -1 } }
    });
    const title = mobile ? '每日视频数据' : 'Daily metadata';
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const p = url.pathname;
      if (p === '/home') return route.fulfill({ contentType: 'text/html', body: consoleHtml(mobile ? 'zh-CN' : 'en') });
      if (p.startsWith('/assets/')) return route.fulfill(shellAsset(p));
      if (p === '/api/notifications' || p === '/api/state') return route.fulfill({ contentType: 'application/json', body: 'null' });
      if (p === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': connected\n\n' });
      if (p.startsWith('/api/schedules')) {
        if (route.request().method() === 'GET') {
          if (p.endsWith(`/runs/${planId}`)) return route.fulfill({ json: { at: run.at, run: planId, status: 'succeeded', mode: 'module', rows: 1, result: [{ note: 'read by itself' }] } });
          if (p.endsWith('/runs') && item?.module) return route.fulfill({ json: { runs: moduleRuns } });
          if (p.endsWith('/runs')) return route.fulfill({ json: { runs: [contentType === 'VideoObject' ? run : metadata()] } });
          const { status, at, message } = run;
          const last = hasRun ? { status, at, message, features: { characters: 280, lines: 12, numbers: 5 } } : undefined;
          const items = item ? [{ ...item, revision: 'fixture', last, nextAt: item.interval?.anchor ?? run.at }] : [];
          return route.fulfill({ json: { items, scripts: ['daily'], modules, agentReady } });
        }
        const data = route.request().postDataJSON();
        if (p.endsWith('/when')) return route.fulfill({ json: await input.preview(data) });
        if (p.endsWith('/remove')) [binned, item] = [item, undefined];
        else if (p.endsWith('/restore')) [item, binned] = [binned, undefined];
        else if (p.endsWith('/review')) {
          assert.equal(data.run, run.run);
          run.review = data.decision;
        }
        else if (p.endsWith('/enabled')) item!.enabled = data.enabled;
        else if (p.endsWith('/run')) hasRun = true;
        else {
          const { revision, ...plan } = data;
          assert.equal(revision, item ? 'fixture' : undefined);
          item = { ...input.read(plan).plan, id: planId };
          return route.fulfill({ json: { id: planId, revision: 'fixture' } });
        }
      }
      return route.fulfill({ json: p === '/api/human-help' ? [] : {} });
    });
    const shot = async (name: string) => {
      await page.evaluate(() => window.scrollTo(0, 0));
      const issues = await page.evaluate(() => {
        const failures: string[] = [];
        if (document.documentElement.scrollWidth > innerWidth + 1) failures.push('page');
        const nav = document.querySelector('#nav')!;
        if (innerWidth < 560 && (nav.scrollWidth > nav.clientWidth || nav.clientHeight > 80)) failures.push('navigation');
        const controls = [...document.querySelectorAll<HTMLElement>('.sc-form button,.sc-form input,.sc-form textarea,.sc-form select,.wl-pane button,.wl-top button,.sc-days span,.dialog button')];
        for (const el of controls) {
          if (el.closest('[hidden]') || !el.checkVisibility()) continue;
          const box = el.getBoundingClientRect();
          if (box.width < 14 || box.height < 14 || box.left < 0 || box.right > innerWidth + 1) failures.push(el.outerHTML);
        }
        for (const bar of document.querySelectorAll('.sc-row,.sc-days,.sc-period,.sc-time,.sc-clock')) {
          const cells = [...bar.children].map(child => child.getBoundingClientRect());
          for (const [i, a] of cells.entries()) for (const b of cells.slice(i + 1)) {
            if (Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)) failures.push(bar.outerHTML);
          }
        }
        return failures;
      });
      assert.deepEqual(issues, []);
      await page.screenshot({ path: join(output, (mobile ? 'phone' : 'desktop') + '-' + name + '.png'), fullPage: true });
    };
    const action = (id: string) => page.locator('[data-sc="' + id + '"]');
    // Exporting and deleting are behind "more", away from what is pressed every day.
    const use = async (id: string) => {
      if (id === 'remove') { await use('more'); await page.locator('.menu .danger').click(); return; }
      if (mobile) await action(id).tap(); else await action(id).click();
    };
    const openItem = async () => { if (!await action('edit').isVisible()) await page.locator('.wl-table [data-open]').first().click(); await action('edit').waitFor(); };
    // On a phone the pane lies over the navigation, and Back or its cross comes first.
    const leave = async () => { const shut = page.locator('.wl-pane [data-shut]'); if (await shut.isVisible()) await shut.click(); await page.evaluate(() => { location.hash = '#/skills'; }); };
    const submit = () => page.locator('.sc-form button[type=submit]').click();
    await page.goto('http://waymark.test/home#/schedules');
    assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse) and (hover:none)').matches), mobile);
    await page.locator('.sc .empty').waitFor();
    await shot('empty');
    await use('add');
    await page.fill('[name=name]', title);
    await page.fill('[name=url]', 'https://example.test/channel/23');
    await page.fill('[data-when]', 'every day 07:40 (Asia/Shanghai)');
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-part=time]')?.value === '07:40');
    await page.selectOption('[name=script]', 'daily');
    await page.locator('[data-part=day]').last().uncheck();
    await page.fill('[name=instruction]', 'Extract metrics');
    await submit();
    await page.locator('.sc-form [role=alert]:visible').waitFor();
    await shot('form');
    agentReady = true;
    await page.fill('[name=instruction]', '');
    await submit();
    await action('edit').waitFor();
    assert.deepEqual(item?.days, [1, 2, 3, 4, 5, 6]);
    assert.equal(item?.script, 'daily');
    assert.equal(item?.interval, undefined);
    assert.equal(item?.cohort, undefined);
    await use('toggle');
    await page.locator('.wl-tag').first().waitFor({ state: 'attached' });
    assert.equal(item?.enabled, false);
    await use('toggle');
    await page.locator('.wl-tag').first().waitFor({ state: 'detached' });
    assert.equal(item?.enabled, true);
    await use('edit');
    await page.fill('[name=instruction]', 'Extract metrics');
    await submit();
    await action('run').waitFor();
    assert.equal(item?.instruction, 'Extract metrics');
    await use('run');
    await page.locator('.sc-recent .done').waitFor();
    await shot('run');
    await use('runs');
    await page.locator('.sc-log').waitFor();
    assert.equal(await page.locator('.sc-windows div').count(), 3);
    assert.match(await page.locator('[data-metric=views]').innerText(), /150\s*\(\+18\)/);
    assert.match(await page.locator('[data-metric=likes]').innerText(), /9\s*\(-1\)/);
    assert.match(await page.locator('[data-metric=comments]').innerText(), /0$/);
    assert.equal(await page.locator('[data-metric=shares]').count(), 0);
    assert.match(await page.locator('.sc-video').innerText(), /01:03/);
    assert.equal(await page.locator('.sc-log img').count(), 0);
    const review = async (id: string) => {
      const target = page.locator('[data-decision=' + id + ']');
      if (mobile) await target.tap(); else await target.click();
      await page.locator('[data-decision=' + id + '][aria-pressed=true]').waitFor();
      assert.equal(run.review, id);
    };
    await review('adopt');
    await shot('log');
    await review('reject');
    await page.locator('.dialog .acts .btn').click();
    await use('runs');
    await page.locator('[data-decision=reject][aria-pressed=true]').waitFor();
    await shot('reject');
    await page.locator('.dialog .acts .btn').click();
    await use('edit');
    const mode = async (value: string) => {
      await page.locator(`[data-when-kind="${value === 'interval' ? 'every' : 'days'}"]`).click();
      await page.locator(value === 'interval' ? '[data-part=every]' : '[data-part=time]').waitFor();
    };
    await mode('interval');
    assert.equal(await page.locator('[data-part=time]').count(), 0);
    assert.equal(await page.locator('[data-part=day]').count(), 0);
    await page.fill('[data-part=every]', '6');
    await page.fill('[name=cohort]', '   Games <B>   ');
    await mode('calendar');
    assert.equal(await page.locator('[data-part=time]').inputValue(), '07:40');
    assert.equal(await page.locator('[data-part=day]').last().isChecked(), false);
    await mode('interval');
    if (!mobile) {
      await page.fill('[data-when]', 'every 6 hours from 2027-03-14 02:30 (America/New_York)');
      await submit();
      await page.locator('.sc-form [role=alert]:visible').waitFor();
      assert.equal(item?.interval, undefined);
    }
    await page.fill('[data-part=from]', '2027-01-02T01:21');
    await submit();
    await page.locator('.sc-clock[data-mode=interval]').waitFor();
    const anchor = '2027-01-01T17:21:00.000Z';
    const current = (): Job => item!;
    assert.deepEqual(current().interval, { every: 6, unit: 'hours', anchor });
    assert.equal(current().time, '00:00');
    assert.equal(current().timezone, 'Asia/Shanghai');
    assert.deepEqual(current().days, [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(await page.locator('.sc-cohort').innerText(), 'Games <B>');
    await shot('hourly');
    await use('edit');
    assert.equal(await page.locator('[data-part=from]').inputValue(), '2027-01-02T01:21');
    await page.selectOption('[data-part=unit]', 'days');
    await page.fill('[data-part=every]', '91');
    assert.equal(await page.locator('[data-part=every]').evaluate((n: HTMLInputElement) => n.validity.valid), true, 'a quarter between two runs is up to the person (#220)');
    await page.fill('[data-part=every]', '3');
    await shot('interval');
    await submit();
    await action('edit').waitFor();
    assert.deepEqual(current().interval, { every: 3, unit: 'days', anchor });
    for (contentType of ['VideoGame', 'WebApplication', 'SoftwareApplication', 'MobileApplication', 'CreativeWork']) {
      await use('runs');
      await page.locator('[data-type=' + contentType + ']').waitFor();
      assert.match(await page.locator('[data-metric=downloads]').innerText(), /0\s*\(0\)/);
      assert.match(await page.locator('[data-metric=plays]').innerText(), /181\s*\(\+7\)/);
      assert.match(await page.locator('[data-metric=ratings]').innerText(), /91\s*\(-1\)/);
      assert.match(await page.locator('[data-metric=reviews]').innerText(), /14$/);
      assert.equal(await page.locator('[data-metric=likes]').count(), 0);
      if (contentType === 'VideoGame') await shot('game');
      await page.locator('.dialog .acts .btn').click();
    }
    await use('edit');
    await mode('calendar');
    await page.fill('[name=cohort]', '');
    await page.fill('[data-part=time]', '09:33');
    await submit();
    await page.locator('.sc-clock[data-mode=calendar]').waitFor();
    assert.equal(current().interval, undefined);
    assert.equal(current().cohort, undefined);
    assert.equal(current().time, '09:33');
    // Into the trash without a question, since it comes back whole (#238).
    await use('remove');
    await page.locator('.sc .empty').waitFor();
    await shot('remove');
    await page.locator('#toast button').click();
    await openItem();
    await page.locator('.sc-clock[data-mode=calendar]').waitFor();
    await use('remove');
    await page.locator('.sc .empty').waitFor();
    await use('add');
    // Without modules there are two kinds of plan: a page and a list of pages (#136).
    assert.deepEqual(await page.locator('[name=kind] option').evaluateAll(all => all.map(option => (option as HTMLOptionElement).value)), ['page', 'items']);
    await mode('interval');
    await page.fill('[name=name]', 'New interval');
    await page.fill('[name=url]', 'https://example.test/');
    await page.fill('[data-part=every]', '720');
    await page.fill('[name=cohort]', 'A');
    await submit();
    await action('edit').waitFor();
    assert.equal(current().timezone, await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone));
    assert.equal(current().interval?.every, 720);
    assert.equal(Date.parse(current().interval!.anchor) % 60000, 0);
    await leave();
    await page.locator('a[href="#/schedules"]').first().click();
    await openItem();
    await page.locator('.sc-clock[data-mode=interval]').waitFor();

    // #173: the other kind of plan.
    modules = [{ id: 'price-watch', description: 'Prices of two shops', trusted: true }, { id: 'unread', description: 'Not looked at', trusted: false }];
    item = undefined; hasRun = false;
    await leave();
    await page.locator('a[href="#/schedules"]').first().click();
    await use('add');
    await page.fill('[name=name]', 'Prices');
    await page.fill('[name=cohort]', 'left over');
    await page.selectOption('[name=kind]', 'module');
    assert.equal(await page.locator('[name=url]').isVisible(), false);
    assert.equal(await page.locator('[name=instruction]').isVisible(), false);
    assert.equal(await page.locator('[name=module] option[value=unread]').isDisabled(), true);
    assert.equal(await page.locator('[name=module]').inputValue(), 'price-watch');
    await shot('module-form');
    await submit();
    await action('edit').waitFor();
    assert.equal(current().module, 'price-watch');
    assert.deepEqual([current().url, current().cohort, current().limitMinutes], [undefined, undefined, undefined]);
    assert.match(await page.locator('.wl-pane').innerText(), /price-watch/);
    await use('edit');
    await page.fill('[name=limitMinutes]', '45');
    await submit();
    await action('edit').waitFor();
    assert.equal(current().limitMinutes, 45);
    const recorded = { at: run.at, status: 'succeeded', mode: 'module' };
    moduleRuns = [
      { ...recorded, run: run.run, message: '2 rows', rows: 2, result: { rows: [{ product: '<img src=x onerror=alert(1)>', price: 12.5 }, { product: 'Desk', price: 80, tags: ['new'] }], currency: 'EUR' } },
      { ...recorded, run: planId, message: '900 rows', rows: 900, resultOmitted: true },
      { ...recorded, run: planId, status: 'failed', message: 'The price list is empty.' }
    ];
    await use('runs');
    await page.locator('.sc-log').waitFor();
    assert.deepEqual(await page.locator('.sc-table th').allTextContents(), ['product', 'price', 'tags']);
    assert.deepEqual(await page.locator('.sc-table tr').nth(1).locator('td').allTextContents(), ['<img src=x onerror=alert(1)>', '12.5', '']);
    assert.equal(await page.locator('.sc-table tr').nth(2).locator('td').nth(2).textContent(), '["new"]');
    assert.match(await page.locator('.sc-returned[data-result=json]').innerText(), /"currency": "EUR"/);
    assert.match(await page.locator('.sc-log').innerText(), /The price list is empty\./);
    assert.equal(await page.locator('.sc-log img').count(), 0);
    await shot('module-log');
    // A result that did not fit into the list is read when it is asked for.
    if (mobile) await page.locator('[data-result=omitted]').tap(); else await page.locator('[data-result=omitted]').click();
    await page.getByText('read by itself').waitFor();
    await page.locator('.dialog .acts .btn').click();
    // Trust was taken back after the plan was made: it stays visible, and saving it asks for another.
    modules[0].trusted = false;
    await leave();
    await page.locator('a[href="#/schedules"]').first().click();
    await openItem();
    await use('edit');
    assert.match(await page.locator('[name=module] option:checked').innerText(), /price-watch/);
    await submit();
    assert.equal(await page.locator('.sc-form').isVisible(), true);
    assert.deepEqual(errors, []);
    await page.close();
    store.close();
    console.log(mobile ? 'phone PASS' : 'desktop PASS');
  }
} finally {
  await browser.close();
}
