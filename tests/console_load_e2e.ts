import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright-core';
import { downloadJobs } from './fixtures/consoleDownloadJobs.js';
import { searchJobs } from './fixtures/consoleSearchJobs.js';
import { settingsJobs } from './fixtures/consoleSettingsJobs.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { reading } from './fixtures/consoleChecks.js';
import { consoleLoad, serveConsole, type Scale } from './fixtures/consoleLoad.js';

// #231: the console with the real peak in it and with four times that. A page may not get longer than its budget, and
// one thing among many is found without scrolling. The tour (console_tour_e2e.ts) looks at a real server with little in it.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-console-load');
mkdirSync(out, { recursive: true });
const FORMS = {
  desktop: { viewport: { width: 1440, height: 900 } },
  middle: { viewport: { width: 1024, height: 768 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
} satisfies Record<string, BrowserContextOptions>;
type Form = keyof typeof FORMS;

/** What a page may cost. `rows`: whole rows on the first screen with four times the load. `screens`: its whole length. */
const BUDGET: Record<string, { rows?: Partial<Record<Form, number>>; screens?: Partial<Record<Form, number>> }> = {
  home: { rows: { desktop: 14, middle: 10, phone: 8 }, screens: { desktop: 1, middle: 1, phone: 2 } },
  schedules: { rows: { desktop: 12, middle: 8, phone: 8 } },
  network: { rows: { desktop: 12, middle: 8, phone: 7 } }, proxies: { rows: { desktop: 12, middle: 8, phone: 6 } }, 'sign-ins': { rows: { desktop: 12, middle: 8, phone: 7 } },
  tabs: { rows: { desktop: 11, middle: 8, phone: 6 } }, downloads: { rows: { desktop: 11, middle: 8, phone: 7 } }, history: { rows: { desktop: 11, middle: 8, phone: 7 } }
};
const only = process.argv.slice(2);
const problems: string[] = [];
const say = (where: string, ok: boolean, what: string) => { if (!ok) problems.push(`${where}: ${what}`); };

async function open(browser: Browser, form: Form, scale: Scale, hash: string, language = 'en', change: (load: ReturnType<typeof consoleLoad>) => void = () => undefined) {
  const load = consoleLoad(scale);
  change(load);
  const context = await browser.newContext({ ...FORMS[form], locale: language }), page = await context.newPage(), where = [hash, form, `x${scale}`, language, load.theme, load.ui.density].filter(word => word !== 'light' && word !== 'comfortable').join(' ');
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => say(where, false, `script error: ${error.message}`));
  await page.addInitScript('globalThis.__name = value => value');
  const served = await serveConsole(page, load, language);
  await page.goto(`http://waymark.test/home#/${hash === 'home' ? '' : hash}`);
  await page.waitForFunction(() => { const view = document.querySelector('#view'); return Boolean(view?.children.length) && !view!.querySelector('.skeleton'); });
  return { page, load, served, where, context };
}

/** Length, first screen, overflow, targets for a finger, and words that are cut without saying so. */
async function fits({ page, where }: { page: Page; where: string }, name: string, form: Form, scale: Scale) {
  await page.screenshot({ path: join(out, `${where.replace(/[^\w-]+/g, '-')}.png`) });
  const seen = await page.evaluate(touch => {
    const shown = (el: Element) => (el as HTMLElement).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const rows = [...document.querySelectorAll('.wl-table [data-row],.hm-row')].filter(shown).map(el => el.getBoundingClientRect());
    const floor = Math.min(innerHeight, ...[...document.querySelectorAll('.nav,.tabbar')].filter(shown).map(el => el.getBoundingClientRect()).filter(box => box.top > innerHeight / 2 && box.width > innerWidth / 2).map(box => box.top));
    const wide = [...document.querySelectorAll('body *')].filter(el => shown(el) && !el.closest('svg,.sr')).filter(el => {
      const box = el.getBoundingClientRect();
      if (box.width < 2 || box.right <= innerWidth + 1) return false;
      for (let up = el.parentElement; up; up = up.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(up).overflowX) && up !== document.body && up !== document.documentElement) return false;
      return true;
    }).map(el => `${el.localName}.${el.className}`);
    const small = !touch ? [] : [...document.querySelectorAll('button,select,input:not([type=checkbox]):not([type=radio]),a.btn')].filter(shown).filter(el => { const box = el.getBoundingClientRect(); return box.width > 0 && (box.height < 43.5 || box.width < 31.5); }).map(el => el.getAttribute('aria-label') || el.textContent!.trim().slice(0, 24) || el.className);
    const cut = [...document.querySelectorAll('.wl-c')].filter(el => shown(el) && !el.querySelector('.sr')).filter(el => el.scrollWidth > el.clientWidth + 1 && !el.closest('[title]')?.getAttribute('title') && !el.closest('.wl-name')).map(el => el.textContent!.trim().slice(0, 30));
    const title = document.createRange();
    title.selectNodeContents(document.querySelector('.pg-views [aria-current]') ?? document.querySelector('h1.page')!);
    const bar = document.querySelector('#nav')!.getBoundingClientRect(), under = bar.top > innerHeight / 2 ? bar.height - parseFloat(getComputedStyle(document.querySelector('.view')!).paddingBottom) : 0;
    return { under, lines: new Set([...title.getClientRects()].map(({ top }) => Math.round(top))).size, screens: document.documentElement.scrollHeight / innerHeight, first: rows.filter(box => box.top >= 0 && box.bottom <= floor + 1).length, rows: rows.length, over: document.documentElement.scrollWidth > innerWidth + 1, wide: [...new Set(wide)].slice(0, 4), small: [...new Set(small)].slice(0, 6), cut: [...new Set(cut)].slice(0, 4) };
  }, form === 'phone');
  const budget = BUDGET[name], rows = budget?.rows?.[form], screens = budget?.screens?.[form];
  say(where, form !== 'phone' || seen.under < 0, `the end of the page lies ${seen.under} px under the bar`);
  say(where, seen.lines === 1, `the title stands in ${seen.lines} lines`);
  say(where, !seen.over && !seen.wide.length, `runs out of the window: ${seen.wide.join(', ')}`);
  say(where, !seen.small.length, `too small for a finger: ${seen.small.join('; ')}`);
  say(where, !seen.cut.length, `cut without a tooltip: ${seen.cut.join('; ')}`);
  const { faint, long } = await reading(page);
  say(where, !faint.length, `hard to read: ${faint.join('; ')}`);
  say(where, !long.length, `text wider than one reads: ${long.join('; ')}`);
  // The fonts of a bare Linux are wider than Segoe UI and San Francisco: a German title may take a line more there.
  const least = rows !== undefined && process.platform === 'linux' && !/ en\b/.test(where) ? rows - 1 : rows;
  if (least !== undefined && scale === 4) say(where, seen.first >= least, `${seen.first} whole rows on the first screen, the budget is ${least}`);
  if (screens !== undefined) say(where, seen.screens <= screens, `${seen.screens.toFixed(1)} screens long, the budget is ${screens}`);
  return `${where}: ${seen.screens.toFixed(1)} screens, ${seen.first} of ${seen.rows} rows on the first`;
}

const jobs: Record<string, (browser: Browser) => Promise<string | void>> = {};
for (const name of Object.keys(BUDGET)) for (const form of Object.keys(FORMS) as Form[]) for (const scale of [1, 4] as const) for (const language of form === 'middle' || scale === 1 ? ['en'] : ['en', 'de', 'zh-CN']) {
  jobs[`${name} ${form} x${scale} ${language}`] = async browser => { const it = await open(browser, form, scale, name, language); const line = await fits(it, name, form, scale); await it.context.close(); return line; };
}

// The greeting changes with the hour and language. A wide one can wrap the search field onto its own row.
for (const language of ['en', 'de', 'es', 'fr', 'ja', 'ko', 'pt', 'zh-CN', 'zh-TW']) jobs[`home phone: every greeting of the day in one line, ${language}`] = async browser => {
  const { page, context, where } = await open(browser, 'phone', 1, 'home', language), greetings = new Set<string>();
  for (const width of [390, 320]) for (const hour of [2, 8, 12, 15, 20]) {
    await page.setViewportSize({ width, height: 844 });
    await page.clock.setFixedTime(new Date().setHours(hour, 0, 0, 0));
    await page.evaluate(() => { location.hash = '#/tasks'; });
    await page.waitForFunction(() => !document.querySelector('.hm'));
    await page.evaluate(() => { location.hash = '#/'; });
    await page.locator('.hm-row').first().waitFor();
    const seen = await page.evaluate(() => {
      const range = document.createRange(), title = document.querySelector('.hm h1.page')!;
      range.selectNodeContents(title);
      return { said: title.textContent!, lines: new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size,
        over: document.documentElement.scrollWidth > innerWidth + 1, field: document.querySelector('.hm #go')!.getBoundingClientRect().width,
        top: document.querySelector('.need .hm-row')!.getBoundingClientRect().top };
    });
    greetings.add(seen.said);
    say(`${where} ${width}`, seen.top <= 160, `after "${seen.said}" the first thing that waits starts at ${seen.top}`);
    say(`${where} ${width}`, seen.lines === 1 && !seen.over && seen.field >= 110, `"${seen.said}" stands in ${seen.lines} lines beside a field of ${Math.round(seen.field)} px`);
  }
  assert.ok(greetings.size >= 4, [...greetings].join(', '));
  await context.close();
};

// #240: what reads in light reads in dark, and compact shows a fifth more of every list on the first screen. The heading of a day counts as a line: where it falls depends on the hour.
for (const name of Object.keys(BUDGET)) for (const form of Object.keys(FORMS) as Form[]) {
  jobs[`${name} ${form} compact and dark`] = async browser => {
    const seen: number[] = [];
    for (const density of ['comfortable', 'compact'] as const) {
      const it = await open(browser, form, 4, name, form === 'middle' ? 'de' : 'zh-CN', load => { load.theme = 'dark'; load.ui.density = density; });
      await fits(it, name, form, 4);
      seen.push(await it.page.evaluate(() => { const floor = Math.min(innerHeight, ...[...document.querySelectorAll('.nav')].map(el => el.getBoundingClientRect().top).filter(top => top > innerHeight / 2)); return [...document.querySelectorAll('.wl-table [data-row],.wl-g,.hm-row')].filter(el => el.getBoundingClientRect().bottom <= floor + 1).length; }));
      await it.context.close();
    }
    if (name !== 'home') say(`${name} ${form}`, seen[1] >= seen[0] * 1.2, `compact shows ${seen[1]} lines on the first screen, comfortable ${seen[0]}`);
    return `${name} ${form}: ${seen[0]} lines on the first screen, compact ${seen[1]}`;
  };
}

const broken = (plan: ReturnType<typeof consoleLoad>['schedules'][number]) => plan.enabled && ['failed', 'interrupted'].includes(String(plan.last.status));
const shownRows = (page: Page) => page.locator('.wl-table [data-row]');
for (const form of ['desktop', 'phone'] as const) {
  jobs[`list ${form}: search, pane, Back`] = async browser => {
    const { page, context } = await open(browser, form, 4, 'schedules');
    await page.locator('.wl-search input').fill('export shop 10');
    assert.equal(await shownRows(page).count(), 1);
    await page.locator('.wl-table [data-open]').click();
    await page.locator('.wl-pane h2').waitFor();
    assert.equal(await page.locator('.wl-pane h2').innerText(), 'Order export from the shop 10');
    assert.match(page.url(), /open=plan9/);
    await page.screenshot({ path: join(out, `pane-${form}.png`) });
    await page.goBack();
    await page.locator('.wl-pane').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.wl-search input').inputValue(), 'export shop 10', 'the search is still there');
    // Searched further while the pane was open: closing it does not bring the old search back.
    await page.locator('.wl-search input').fill('order');
    await page.locator('.wl-table [data-open]').first().click();
    await page.locator('.wl-pane [data-shut]').click();
    await page.locator('.wl-pane').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.wl-search input').inputValue(), 'order');
    assert.equal(await shownRows(page).count(), 3);
    // A link to one item from a notification, and a reason that is read without a press.
    await page.goto('http://waymark.test/home#/schedules?show=failed&open=plan2');
    await page.locator('.wl-pane h2').waitFor();
    assert.match((await page.locator('.wl-table').textContent())!, /Timeout 30000ms exceeded/);
    assert.match(await page.locator('.wl-pane').innerText(), /212 orders exported/);
    await context.close();
  };
}
for (const form of ['desktop', 'phone'] as const) {
  jobs[`places ${form}: every address of today still leads somewhere, and each place is named`] = async browser => {
    const { page, context, where } = await open(browser, form, 4, 'home', 'de');
    const LANDS: Record<string, [place: string, title: string]> = {
      '': ['Startseite', ''], tabs: ['Aufgaben', 'Tabs'], downloads: ['Aufgaben', 'Downloads'], files: ['Aufgaben', 'Downloads'], history: ['Aufgaben', 'Aufgaben'], 'history?client=codex': ['Aufgaben', 'Aufgaben'], 'history?filter=needs': ['Aufgaben', 'Aufgaben'], 'history/working0': ['Aufgaben', ''], schedules: ['Zeitpläne', 'Zeitpläne'], network: ['Konten', 'Konten'], 'settings?section=profiles': ['Konten', 'Konten'],
      proxies: ['Konten', 'Proxys'], 'sign-ins': ['Konten', 'Anmeldungen'], accounts: ['Konten', 'Konten'], tasks: ['Aufgaben', 'Aufgaben'], automations: ['Automationen', 'Automationen'], skills: ['Automationen', 'Skills'], insights: ['Statistiken', ''], agents: ['Verbundene Agenten', 'Verbundene Agenten'],
      settings: ['Einstellungen', 'Einstellungen'], 'settings?section=signins': ['Einstellungen', form === 'phone' ? 'Gespeicherte Anmeldungen' : 'Einstellungen'], 'settings?section=storage': ['Einstellungen', form === 'phone' ? 'Speicher und Abgleich' : 'Einstellungen'], capabilities: ['Einstellungen', 'Einstellungen'], 'no-such-page': ['Startseite', '']
    };
    for (const [hash, [place, title]] of Object.entries(LANDS)) {
      await page.evaluate(to => { location.hash = '#/' + to; }, hash);
      await page.waitForFunction(() => document.querySelector('#view h1,#view h2') && !document.querySelector('#view>.skeleton'));
      const at = await page.evaluate(() => ({ place: document.querySelector('#nav [aria-current=page]>span')?.textContent, view: document.querySelector('.pg-views [aria-current=page]')?.textContent ?? document.querySelector('h1.page')?.textContent, over: document.documentElement.scrollWidth - innerWidth }));
      say(where, at.place === place && (!title || at.view === title), `#/${hash} shows ${at.place} · ${at.view}`);
      say(where, at.over <= 0, `#/${hash} is ${at.over} px too wide`);
    }
    // The view of a place that was looked at last opens again.
    await page.evaluate(() => { location.hash = '#/proxies'; });
    await page.locator('.wl.px').waitFor();
    await page.evaluate(() => { location.hash = '#/'; });
    await page.locator('#nav-links a', { hasText: 'Konten' }).click();
    await page.locator('.wl.px').waitFor();
    if (form === 'phone') {
      for (const [width, height] of [[360, 640], [390, 844]]) {
        await page.setViewportSize({ width, height });
        const cut = await page.evaluate(() => [...document.querySelectorAll('#nav-links>*')].filter(el => (el as HTMLElement).offsetParent && el.localName !== 'hr').map(el => { const box = el.getBoundingClientRect(), word = el.querySelector('span')!; return { word: word.textContent, small: box.width < 44 || box.height < 44, cut: word.scrollWidth > word.clientWidth + 1 }; }));
        assert.equal(cut.length, 5);
        say(where, cut.every(({ small, cut }) => !small && !cut), `the bar at ${width} px: ${JSON.stringify(cut.filter(one => one.small || one.cut))}`);
      }
      await page.locator('#nav-more').click();
      assert.deepEqual((await page.locator('.menu button').allInnerTexts()).map(text => text.trim()), ['Alles durchsuchen', 'Automationen', 'Statistiken', 'Verbundene Agenten', 'Einstellungen']);
      await page.locator('.menu button').last().click();
      await page.locator('.set-nav').waitFor();
    }
    await context.close();
  };
  jobs[`accounts ${form}: found by a word, opened, another exit, the bin`] = async browser => {
    const { page, context, served } = await open(browser, form, 4, 'network');
    await page.locator('.wl-search input').fill('service 13');
    assert.equal(await shownRows(page).count(), 1);
    await page.keyboard.press('Enter');
    await page.locator('.wl-pane h2').waitFor();
    assert.equal(await page.locator('.wl-pane h2').innerText(), 'Service 13');
    await page.keyboard.press('Escape');
    await page.locator('.wl-pane').waitFor({ state: 'hidden' });
    await page.locator('.wl-table [data-act-of]').click();
    await page.waitForTimeout(150);
    assert.deepEqual(served.sent.filter(({ path }) => path !== 'network').map(({ path }) => path), ['profiles/acct-13/open-tab']);
    // The exit is changed in the row where a mouse is, in the pane where a finger is.
    if (form === 'desktop') await page.locator('.wl-table button.ac-exit').click();
    else { await page.locator('.wl-table [data-open]').click(); await page.locator('.wl-pane [data-do=exit]').click(); }
    await page.locator('#nw-q').fill('JP node 34');
    await page.locator('#nw-list .nw-opt').click();
    await page.waitForFunction(() => (document.querySelector('#layer') as HTMLElement).hidden);
    assert.deepEqual(served.sent.at(-1)?.path === 'network' ? served.sent.filter(({ body }) => (body as { action?: string })?.action === 'assign').map(({ body }) => body) : [], [{ action: 'assign', profile: 'acct-13', node: 'JP node 34' }]);
    await page.goto('http://waymark.test/home#/network?show=trash');
    await page.locator('[data-open="trash:old-shop"]').click();
    await page.locator('.wl-pane [data-do=restore]').click();
    await page.waitForFunction(() => !(document.querySelector('#toast') as HTMLElement).hidden);
    assert.equal(served.sent.filter(({ path }) => path === 'profiles/trash/old-shop/restore').length, 1);
    await page.goto('http://waymark.test/home#/network');
    await page.locator('.wl-table [data-row]').first().waitFor();
    assert.equal(await page.locator('[data-row^="trash:"]').count(), 0, 'what is in the bin is not among the accounts');
    await context.close();
  };
  jobs[`tasks ${form}: by day, older ones found on the server, a step on, and back to the same place`] = async browser => {
    const { page, context, served, load } = await open(browser, form, 4, 'history?client=codex');
    assert.equal(await page.locator('.wl-chip[aria-pressed=true]').getAttribute('data-show'), 'ai-codex', 'an address of before');
    const asked: string[] = [];
    page.on('request', request => { if (request.url().includes('/api/tasks?')) asked.push(new URL(request.url()).search); });
    await page.locator('[data-show=all]').click();
    await page.locator('.wl-search input').fill('shop 2');
    await page.waitForTimeout(500);
    assert.ok(asked.some(query => query.includes('q=shop+2')), `asks the server for older ones: ${asked}`);
    const id = await shownRows(page).first().getAttribute('data-row'), before = await shownRows(page).count();
    await page.locator('.wl-table [data-act-of]').first().click();
    await page.locator('.back').click();
    await page.locator('.wl-table [data-row]').first().waitFor();
    await page.goBack(); await page.goBack();
    await page.waitForFunction(() => location.hash.includes('q=shop'));
    await shownRows(page).first().waitFor();
    assert.deepEqual([await shownRows(page).count(), await shownRows(page).first().getAttribute('data-row')], [before, id]);
    await page.goto('http://waymark.test/home#/history');
    await page.locator('.wl-g').first().waitFor();
    assert.match(await page.locator('.wl-g').first().innerText(), /Today/);
    void served; void load;
    await context.close();
  };
  jobs[`tabs ${form}: one word and one press to a tab, twenty closed of which one says no`] = async browser => {
    const { page, context, served } = await open(browser, form, 4, 'tabs');
    await page.locator('.wl-search input').fill('page 104');
    assert.equal(await shownRows(page).count(), 1);
    served.answers.set('POST tabs/activate', () => ({ ok: true, page: 104, window: form === 'desktop' }));
    await page.route('**/copilot/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>live</h1>' }));
    await page.locator('.wl-table [data-act-of]').click();
    if (form === 'phone') { await page.waitForURL(/copilot\/104\?back=%23%2Ftabs/); await page.goBack(); await page.locator('.wl-search input').waitFor(); }
    assert.deepEqual(served.sent.at(-1), { method: 'POST', path: 'tabs/activate', body: { id: 104, show: form === 'desktop' } });
    await page.goto('http://waymark.test/home#/tabs?q=shop&show=loaded');
    await shownRows(page).first().waitFor();
    const listed = Number((await page.locator('.wl-total').innerText()).split('/')[0]);
    await page.locator('.wl-top [data-do=more]').click();
    await page.locator('.menu .danger').click();
    assert.equal(await page.locator('#tb-pick input').count(), listed);
    await page.locator('#tb-pick input').first().uncheck();
    served.answers.set('POST tabs/close', body => { const { ids, anyway } = body as { ids: number[]; anyway?: boolean }; return anyway ? { done: ids.map(id => ({ id })), kept: [] } : { done: ids.slice(1).map(id => ({ id })), kept: [{ id: ids[0], reason: 'unsaved_input' }] }; });
    await page.locator('.dialog .danger').click();
    await page.locator('#tb-pick em').waitFor();
    assert.match(await page.locator('.dialog').innerText(), /unsent|not sent|unsaved/i);
    assert.equal(await page.locator('#tb-pick input').count(), 1);
    await page.screenshot({ path: join(out, `tabs-kept-${form}.png`) });
    await page.locator('.dialog .danger').click();
    await page.waitForFunction(() => (document.querySelector('#layer') as HTMLElement).hidden);
    const asked = served.sent.filter(({ path }) => path === 'tabs/close').map(({ body }) => body as { ids: number[]; anyway?: boolean });
    assert.deepEqual([asked[0].ids.length, asked[0].anyway, asked[1].ids, asked[1].anyway], [listed - 1, undefined, [asked[0].ids[0]], true]);
    await page.locator('#toast button').click();
    await page.waitForTimeout(150);
    assert.equal(served.sent.at(-1)?.path, 'tabs/reopen');
    await context.close();
  };
}
for (const form of ['desktop', 'phone'] as const) for (const language of ['en', 'zh-CN']) {
  const shot = (page: Page, name: string) => page.screenshot({ path: join(out, `several-${name}-${form}-${language}.png`) });
  const bar = (page: Page) => page.locator('.wl-picked');
  /** Chooses the rows a search finds: with a box beside each, or with a press on the row after "Choose". */
  const choose = async (page: Page, words: string, most: number) => {
    await page.locator('.wl-search input').fill(words);
    const rows = shownRows(page), count = Math.min(most, await rows.count());
    if (form === 'phone' && await page.locator('.wl-choose').isVisible()) await page.locator('.wl-choose').tap();
    for (let i = 0; i < count; i++) if (form === 'phone') await rows.nth(i).tap(); else await rows.nth(i).locator('[data-pick]').click();
    return count;
  };
  jobs[`several ${form} ${language}: chosen under two searches, done by the server with the page closed, three named and tried again alone`] = async browser => {
    const { page, context, served, where } = await open(browser, form, 4, 'schedules', language);
    assert.equal(await page.locator('.wl-picked').isVisible(), false);
    if (form === 'phone') assert.equal(await page.locator('[data-pick]').count(), 0, 'no boxes before one wants to choose');
    const one = await choose(page, 'metrics', 9), two = await choose(page, 'shop', 9);
    assert.ok(one >= 2 && two >= 2);
    assert.match(await bar(page).innerText(), new RegExp(`${one + two}[^]*${one}`), 'how many are chosen, and how many of them are not in sight');
    await shot(page, 'chosen');
    await fits({ page, where: `${where} choosing` }, 'choosing', form, 1);
    await page.locator('.wl-search input').fill('');
    if (form === 'phone') {
      // The bar of what is chosen stands above the one of the console, and a notice above both.
      const [own, nav] = [(await bar(page).boundingBox())!, (await page.locator('#nav').boundingBox())!];
      assert.ok(own.y + own.height <= nav.y, `${own.y + own.height} over ${nav.y}`);
      await bar(page).locator('[data-bulk=more]').tap();
      await page.locator('.menu button', { hasText: /all 24|全选 24/ }).tap();
    } else await bar(page).locator('[data-bulk=all]').click();
    assert.match(await bar(page).innerText(), /24/);
    const ids = await shownRows(page).evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.row!));
    for (const [n, reason] of [[2, 'running'], [5, 'running'], [9, 'gone']] as const) served.bulk.keeps.set(ids[n], reason);
    served.bulk.wait = 60;
    await bar(page).locator('[data-bulk="act:pause"]').click();
    await page.locator('.wl-result').waitFor();
    // Away at once: the server goes on, and what came of it is there on return.
    await page.goto('http://waymark.test/home#/');
    await page.locator('.hm').waitFor();
    assert.equal(served.bulk.jobs.list()[0].endedAt, undefined);
    for (const end = Date.now() + 5000; !served.bulk.jobs.list()[0].endedAt && Date.now() < end;) await page.waitForTimeout(50);
    await page.goto('http://waymark.test/home#/schedules');
    const result = page.locator('.wl-result');
    await result.locator('dl').waitFor();
    assert.match(await result.locator('b').innerText(), language === 'en' ? /Paused: 21 · 3 left/ : /暂停了 21 个 · 3 个没动/);
    assert.equal(await result.locator('dd span').count(), 3, 'each that was kept is named');
    await shot(page, 'result');
    await fits({ page, where: `${where} result` }, 'choosing', form, 1);
    served.bulk.keeps.clear();
    await result.locator('[data-bulk=again]').click();
    await page.waitForFunction(() => !document.querySelector('.wl-result dl') && document.querySelector('.wl-result b'));
    const sent = served.sent.filter(({ path }) => path === 'bulk').map(({ body }) => (body as { items: { id: string }[] }).items.map(({ id }) => id));
    assert.deepEqual([sent[0].length, sent[1]], [24, [ids[2], ids[5]]], 'only those another try can change');
    await result.locator('[data-bulk=dismiss]').click();
    await result.waitFor({ state: 'detached' });
    await page.reload();
    await shownRows(page).first().waitFor();
    assert.equal(await result.count(), 0, 'dismissed is dismissed');
    await context.close();
  };
  jobs[`several ${form} ${language}: tabs that would lose something stay until the person says so; accounts in use stand apart, with the schedules that would fail`] = async browser => {
    const { page, context, served } = await open(browser, form, 4, 'tabs', language);
    await choose(page, 'shop', 5);
    const ids = await shownRows(page).evaluateAll(rows => rows.map(row => (row as HTMLElement).dataset.row!));
    served.bulk.keeps.set(ids[1], 'unsaved_input').set(ids[3], 'human_help');
    await bar(page).locator('[data-bulk="act:close"]').click();
    await page.locator('.wl-result dl').waitFor();
    await shot(page, 'tabs');
    served.bulk.keeps.clear();
    await page.locator('[data-bulk="extra:0"]').click();
    await page.locator('#tb-pick input').first().uncheck();
    await page.locator('.dialog .danger').click();
    await page.waitForFunction(() => !document.querySelector('.wl-result dl') && document.querySelector('.wl-result b'));
    assert.deepEqual(served.sent.filter(({ path }) => path === 'bulk').map(({ body }) => (body as { items: { id: string }[]; options: object })).map(({ items, options }) => [items.length, options]), [[5, {}], [1, { anyway: true }]]);

    await page.goto('http://waymark.test/home#/network');
    await shownRows(page).first().waitFor();
    if (form === 'phone') await page.locator('.wl-choose').tap();
    for (const row of ['acct-01', 'acct-02', 'acct-03', 'acct-04']) await page.locator(`[data-row="${row}"]`)[form === 'phone' ? 'tap' : 'hover']().then(() => form === 'phone' ? undefined : page.locator(`[data-pick="${row}"]`).click());
    assert.equal(await page.locator('[data-pick="default"]').count(), 0, 'the default account cannot be moved, grouped or given another exit');
    served.bulk.keeps.set('acct-02', 'open-tabs').set('acct-04', 'working');
    if (form === 'phone') { await bar(page).locator('[data-bulk=more]').tap(); await page.locator('.menu .danger').tap(); } else await bar(page).locator('[data-bulk="act:trash"]').click();
    await page.locator('.dialog .bk-list').first().waitFor();
    await shot(page, 'trash');
    const lists = await page.locator('.dialog .bk-list').evaluateAll(all => all.map(list => [...list.querySelectorAll('li')].length));
    assert.deepEqual([lists[0], lists.at(-1)], [2, 2]);
    assert.ok(lists.length === 3 && lists[1] >= 2, 'the schedules that use them are named');
    await page.locator('.dialog .danger').click();
    await page.locator('.wl-result').waitFor();
    const asked = served.sent.filter(({ path }) => path === 'bulk').map(({ body }) => body as { look?: true; items: { id: string }[] }).slice(-2);
    assert.deepEqual(asked.map(({ look, items }) => [look, items.map(({ id }) => id)]), [[true, ['acct-01', 'acct-02', 'acct-03', 'acct-04']], [undefined, ['acct-01', 'acct-03']]]);

    // One group for several, and an exit that is any free one or any of a region, never one by name. The list may have read itself anew meanwhile, so the last request need not be the act.
    const options = () => (served.sent.filter(({ path }) => path === 'bulk').at(-1)!.body as { options: object }).options;
    if (form === 'phone') await page.locator('.wl-choose').tap();
    for (const row of ['acct-05', 'acct-06']) if (form === 'phone') await page.locator(`[data-row="${row}"]`).tap(); else await page.locator(`[data-pick="${row}"]`).click();
    await bar(page).locator('[data-bulk="act:group"]').click();
    await page.locator('#nw-ask input').fill('Night shop');
    await page.locator('#nw-ask .btn').click();
    await page.waitForFunction(() => document.querySelector('.wl-result b')?.textContent?.match(/2/));
    assert.deepEqual(options(), { group: 'Night shop' });
    if (form === 'phone') await page.locator('.wl-choose').tap();
    for (const row of ['acct-05', 'acct-06']) if (form === 'phone') await page.locator(`[data-row="${row}"]`).tap(); else await page.locator(`[data-pick="${row}"]`).click();
    await bar(page).locator('[data-bulk="act:exit"]').click();
    await page.locator('.nw-pick [data-node="region:JP"]').waitFor();
    await shot(page, 'exit');
    assert.equal((await page.locator('.nw-pick [data-node]').evaluateAll(all => all.map(node => (node as HTMLElement).dataset.node!))).every(node => /^(auto|region:..)$/.test(node)), true);
    await page.locator('.nw-pick [data-node="region:JP"]').click();
    await page.waitForFunction(() => document.querySelector('#layer') && (document.querySelector('#layer') as HTMLElement).hidden);
    await page.waitForTimeout(200);
    assert.deepEqual(options(), { node: 'region:JP' });
    await context.close();
  };
}
jobs['several: a mouse finds a box in every row, a range with Shift, and one account has none'] = async browser => {
  const { page, context } = await open(browser, 'desktop', 4, 'schedules');
  await page.locator('[data-pick]').nth(1).click();
  await page.locator('[data-pick]').nth(5).click({ modifiers: ['Shift'] });
  assert.equal(await page.locator('[data-pick]:checked').count(), 5);
  assert.deepEqual(await page.locator('[data-pick-all]').evaluate(box => [(box as HTMLInputElement).checked, (box as HTMLInputElement).indeterminate]), [false, true]);
  // Beside the open pane the list has two lines to a row, and what was chosen stays so.
  await page.locator('.wl-table [data-open]').nth(8).click();
  await page.locator('.wl-pane h2').waitFor();
  assert.equal(await page.locator('[data-pick]:checked').count(), 5);
  await page.screenshot({ path: join(out, 'several-pane-desktop.png') });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-pick]:checked').count(), 0, 'Escape gives up the choice first');
  assert.equal(await page.locator('.wl-pane').isVisible(), true);
  await context.close();
  const alone = await open(browser, 'desktop', 1, 'network', 'en', load => { load.accounts.length = 1; });
  assert.deepEqual([await alone.page.locator('.wl-pick').count(), await alone.page.locator('.wl-choose').isVisible()], [0, false]);
  await alone.context.close();
};
for (const [form, language] of [['desktop', 'zh-CN'], ['phone', 'de']] as const) jobs[`instances ${form} ${language}: eight of them in every state fit, and one that needs its own sign-in says so`] = async browser => {
  const { page, context, served, where } = await open(browser, form, 1, 'home', language);
  assert.equal(await page.locator('[data-instances]').count(), 0, 'one alone has no control for others');
  const row = (port: number, state: string, more: object = {}) => ({ port, state, version: '0.36.0', ...more });
  served.answers.set('GET instances', () => ({ items: [
    row(9510, 'running', { self: true, name: '公司账号', waiting: 3, running: 1 }), row(9520, 'running', { name: 'Collector with a name that is as long as names may be', waiting: 12, running: 40 }), row(9530, 'running', { waiting: 0, running: 2 }),
    row(9540, 'running'), row(9550, 'locked', { name: 'Accounting' }), row(9560, 'silent'), row(9570, 'starting'), { port: 9580, state: 'stopped', name: 'Old' }] }));
  await page.reload();
  await page.locator('.in-line').waitFor();
  if (form === 'phone') { await page.locator('#nav-more').tap(); await page.locator('.menu button').last().tap(); } else await page.locator('.brand').click();
  await page.locator('.in-menu').waitFor();
  await page.screenshot({ path: join(out, `instances-${form}.png`) });
  assert.equal(await page.locator('.in-row').count(), 8);
  assert.match(await page.locator('.in-row').nth(4).innerText(), language === 'de' ? /Eigene Anmeldung/ : /要在它那里登录/);
  const box = (await page.locator('.in-menu').boundingBox())!, view = page.viewportSize()!;
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= view.width && box.y + box.height <= view.height, `${where}: ${JSON.stringify(box)}`);
  assert.deepEqual(await page.locator('.in-row').evaluateAll(rows => rows.filter(el => el.scrollWidth > el.clientWidth + 1).length), 0);
  await context.close();
};
jobs['places: until somebody is connected, that comes second'] = async browser => {
  for (const form of ['desktop', 'phone'] as const) {
    const { page, context, served } = await open(browser, form, 1, 'home', 'de', load => { load.summary.connected = []; });
    served.answers.set('clients', () => ({ mcp: '', clients: [] }));
    await page.reload();
    await page.locator('#nav-links a:nth-child(2)', { hasText: 'AI verbinden' }).click();
    assert.match(page.url(), /#\/agents$/);
    await context.close();
  }
};
jobs['list: events while typing, reading and moving about'] = async browser => {
  const { page, load, served, context } = await open(browser, 'desktop', 4, 'schedules');
  // The fixture has a schedule that runs, so the page asks every two seconds; every answer differs a little.
  let round = 0;
  served.answers.set('GET schedules', () => { round++; load.schedules[4].last = { status: 'succeeded', at: new Date().toISOString(), run: `n${round}`, summary: `round ${round}` }; return { items: [...load.schedules], scripts: [], modules: [], profiles: [], agentReady: true }; });
  const box = page.locator('.wl-search input');
  await box.focus();
  const row = await page.locator('.wl-table [data-row="plan0"]').elementHandle();
  for (const letter of 'metrics') { await page.keyboard.type(letter); await page.waitForTimeout(350); }
  assert.equal(await box.inputValue(), 'metrics');
  assert.equal(await box.evaluate(el => el === document.activeElement && (el as HTMLInputElement).selectionStart), 7);
  await box.fill('');
  await page.evaluate(() => scrollTo(0, 260));
  await page.locator('[data-open="plan12"]').focus();
  const [y, before] = [await page.evaluate(() => scrollY), round];
  for (let left = 40; round < before + 2 && left; left--) await page.waitForTimeout(150);
  assert.ok(round >= before + 2, 'the page asked again');
  assert.equal(await page.evaluate(() => scrollY), y);
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.open), 'plan12');
  assert.match(await page.locator('.wl-table').innerText(), /round \d/);
  assert.equal(await page.evaluate(old => old === document.querySelector('[data-row="plan0"]') || !old!.isConnected, row), true);
  await context.close();
};
for (const form of ['desktop', 'phone'] as const) jobs[`proxies ${form}: somebody with limited rights is not told which hosts skip the proxy, and has the rest of the page`] = async browser => {
  const it = await open(browser, form, 1, 'proxies', 'en', load => { delete (load.network as { directHosts?: string[] }).directHosts; });
  await it.page.locator('.wl.px [data-row]').first().waitFor();
  assert.deepEqual([await it.page.locator('[data-do=direct]').count(), await it.page.locator('[data-do=refresh]').count()], [0, 1]);
  await it.context.close();
};

// #321: such a list stands beside the subscriptions and is told apart; no account is offered its nodes, and the profiles that Waymark collects with are one line below the accounts.
for (const form of ['desktop', 'phone'] as const) jobs[`proxies ${form}: a list that anybody can read, added as one, and who may leave through its nodes`] = async browser => {
  const it = await open(browser, form, 1, 'proxies', 'en', load => {
    Object.assign(load.network, { publicLists: [{ publicList: 1, provider: 'lists.example', nodes: 2, lists: 7 }], exits: { nodes: 40, addresses: 31 } });
    for (const name of ['US open #ab12', 'NL open #cd34']) load.nodes.push({ ...load.nodes[0], id: name, name, usedBy: [], publicList: 1 } as never);
    for (const n of [1, 2, 3]) load.accounts.push({ ...load.accounts[1], name: `collect-${n}`, label: `Collect ${n}`, group: 'Collect', anonymous: true } as never);
  }), { page, served, context } = it, asked = (action: string) => served.sent.map(({ body }) => body as { action?: string }).filter(body => body?.action === action);
  const closed = () => page.waitForFunction(() => (document.querySelector('#layer') as HTMLElement).hidden);
  await page.locator('[data-show=public]').click();
  assert.equal(await shownRows(page).count(), 2);
  await fits(it, 'public nodes', form, 1);
  await page.locator('.wl-top [data-do=add]').click();
  await page.locator('[data-kind=public]').click();
  const box = page.locator('#nw-add textarea'), add = page.locator('#nw-add .btn.primary');
  await box.fill('vless://u@x.example:443?security=tls#A');
  await add.click();
  await page.locator('#nw-err:not([hidden])').waitFor();
  await box.fill('https://lists.example/feed#top');
  await add.click();
  await closed();
  assert.deepEqual(asked('add'), [{ action: 'add', url: 'https://lists.example/feed', public: true }], 'nodes are not sent as a list for everybody');
  await page.locator('[data-list="1"]').click();
  await page.locator('.dialog .danger').click();
  await closed();
  assert.deepEqual(asked('remove'), [{ action: 'remove', publicList: 1 }]);
  await page.goto('http://waymark.test/home#/network');
  await page.locator('[data-fold=Collect]').waitFor();
  assert.equal(await page.locator('[data-row^=collect]').count(), 0);
  await page.locator('[data-fold=Collect]').click();
  assert.equal(await page.locator('[data-row^=collect]').count(), 3);
  assert.match(await shownRows(page).last().getAttribute('data-row') ?? '', /^collect/, 'below the groups of the person');
  for (const [name, most] of [['acct-02', 0], ['collect-1', 3]] as const) {
    await page.goto(`http://waymark.test/home#/network?open=${name}`);
    await page.locator('.wl-pane [data-do=exit]').click();
    const offered = await page.locator('.nw-pick [data-node]').evaluateAll(all => all.map(el => (el as HTMLElement).dataset.node!));
    assert.equal(offered.filter(node => node === 'public' || node.includes(' open #')).length, most, `${name}: ${offered.length} choices`);
    await page.locator('.dialog .acts .btn').click();
    await closed();
  }
  await context.close();
};

// #391: a node that asks not to check its server goes in only after the person has said so, and what a link asks for in vain is told where it was pasted.
for (const [form, language] of [['desktop', 'en'], ['phone', 'zh-CN'], ['phone', 'de']] as const) jobs[`proxies ${form} ${language}: a node whose certificate nobody checks, and an option of no use`] = async browser => {
  const it = await open(browser, form, 1, 'proxies', language), { page, served, context, load } = it, sent: Array<Record<string, unknown>> = [];
  served.answers.set('POST network', body => {
    const asked = body as Record<string, unknown>;
    if (asked.action !== 'add') return { nodes: load.nodes, total: load.nodes.length };
    sent.push(asked);
    return asked.insecure ? { added: 2 } : { added: 1, leftOut: [{ node: 'Loose', reason: 'certificate' }], ignored: [{ node: 'Good', options: ['ech'] }] };
  });
  await page.locator('.wl-top [data-do=add]').click();
  const box = page.locator('#nw-add textarea'), anyway = page.locator('#nw-add [data-sure]');
  await box.fill('trojan://pw@good.example:443?ech=x#Good\nanytls://pw@loose.example:443?insecure=1#Loose');
  assert.equal(await anyway.isVisible(), false);
  await page.locator('#nw-add .btn.primary').click();
  await anyway.waitFor();
  const said = await page.locator('#nw-err').innerText();
  for (const word of ['Loose', 'Good', 'ech']) assert.ok(said.includes(word), said);
  assert.equal(said.split('\n').length, 2, 'one line for each');
  await page.waitForTimeout(300);
  await fits(it, 'add a node', form, 1);
  await page.screenshot({ path: join(out, `node-certificate-${form}-${language}.png`) });
  await anyway.click();
  await page.waitForFunction(() => (document.querySelector('#layer') as HTMLElement).hidden);
  assert.deepEqual(sent.map(({ insecure }) => insecure), [undefined, true]);
  await context.close();
};

jobs['list: keyboard alone'] = async browser => {
  const { page, context } = await open(browser, 'desktop', 4, 'schedules');
  const at = () => page.evaluate(() => { const el = document.activeElement as HTMLElement; return el.dataset.open ?? el.dataset.f ?? el.localName; });
  await page.keyboard.press('/');
  assert.equal(await at(), 'search');
  await page.locator('.wl-table [data-open]').first().focus();
  const first = await at();
  await page.keyboard.press('ArrowDown');
  assert.notEqual(await at(), first);
  const second = await at();
  await page.keyboard.press('Enter');
  await page.locator('.wl-pane h2').waitFor();
  assert.equal(await at(), second, 'beside the list, the focus stays in it');
  await page.keyboard.press('Escape');
  await page.locator('.wl-pane').waitFor({ state: 'hidden' });
  assert.equal(await at(), second);
  const table = await page.locator('.wl-table').evaluate(el => ({ role: el.getAttribute('role'), sorted: el.querySelector('[aria-sort]')?.textContent, heads: el.querySelectorAll('[role=columnheader]').length, cells: el.querySelector('[data-row]')!.querySelectorAll('[role=cell]').length }));
  assert.deepEqual([table.role, table.heads === table.cells], ['table', true]);
  assert.match(table.sorted ?? '', /Next/);
  await context.close();
};
for (const form of ['desktop', 'phone'] as const) {
  jobs[`home ${form}: what waits comes first, nothing hides behind it`] = async browser => {
    const { page, served, context, load } = await open(browser, form, 4, 'home');
    // At a fixed hour: beside a long greeting the search field takes a line of its own on a phone (every greeting has its own check above).
    await page.clock.setFixedTime(new Date().setHours(8, 0, 0, 0));
    await page.evaluate(() => { location.hash = '#/tasks'; });
    await page.waitForFunction(() => !document.querySelector('.hm'));
    await page.evaluate(() => { location.hash = '#/'; });
    await page.locator('.need .hm-row').first().waitFor();
    const floor = form === 'phone' ? 844 : 900, needs = page.locator('.need .hm-row');
    const top = (await needs.first().boundingBox())!.y;
    assert.ok(top <= (form === 'phone' ? 160 : 130), `the first thing that waits starts at ${top}`);
    const failures = needs.filter({ has: page.locator('[data-act=plans-why]') }), box = (await failures.boundingBox())!;
    assert.equal(await failures.locator('b').innerText(), `${load.schedules.filter(broken).length} schedules need attention`);
    assert.ok(box.y + box.height <= floor, `many requests push the failed schedules down to ${box.y}`);
    assert.equal(await page.locator('#nav .badge').first().innerText(), String(load.requests.length + load.schedules.filter(broken).length), 'the number in the navigation');
    await page.screenshot({ path: join(out, `home-attention-${form}.png`) });
    // A step of a running task writes its own line and leaves the focus alone.
    await needs.first().locator('[data-f=help-more]').focus();
    await page.waitForTimeout(1200);
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.f), 'help-more');
    // All of them open in place, and close again.
    const all = page.locator('.need [data-act=home-all]'), before = await needs.count();
    await all.click();
    assert.equal(await needs.count() > before, true);
    await all.click();
    assert.equal(await needs.count(), before);
    // What a phone has no room for is in the menu.
    await needs.first().locator('[data-f=help-more]').click();
    assert.equal(await page.locator('.menu button').count(), 4);
    await page.keyboard.press('Escape');
    // To see why is to have seen it: the line goes, and does not come back.
    await failures.locator('[data-act=plans-why]').click();
    await page.locator('.wl-table [data-row]').first().waitFor();
    assert.match(page.url(), /schedules\?show=failed/);
    await page.screenshot({ path: join(out, `home-failures-${form}.png`) });
    assert.equal(served.sent.filter(({ path }) => path.endsWith('/seen')).length, load.schedules.filter(broken).length);
    await page.goBack();
    await needs.first().waitFor();
    assert.equal(await failures.count(), 0);
    await context.close();
  };
}
jobs['home: as long with little as with much, and quiet with nothing'] = async browser => {
  const heights: number[] = [];
  for (const scale of [1, 4] as const) { const { page, context } = await open(browser, 'phone', scale, 'home'); heights.push(await page.evaluate(() => document.documentElement.scrollHeight)); await context.close(); }
  assert.ok(heights[1] - heights[0] < 260, `the length follows the amount of work: ${heights.join(' → ')}`);
  const { page, context } = await open(browser, 'desktop', 1, 'home', 'en', load => { load.requests.length = 0; load.running.length = 0; load.schedules.length = 0; });
  await page.locator('.hm-quiet').waitFor();
  assert.equal(await page.locator('.need').count(), 0);
  await page.screenshot({ path: join(out, 'home-quiet.png') });
  await context.close();
};
jobs['schedules: an act that fails says so, a form is not drawn over, the trash can be taken back, and gone for good is asked first'] = async browser => {
  const { page, served, context } = await open(browser, 'desktop', 1, 'schedules');
  await page.locator('[data-act-of="plan0"]').click();
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-act-of="plan0"]')?.disabled);
  assert.deepEqual(served.sent.map(({ path }) => path), ['schedules/plan0/run']);
  assert.equal(await page.locator('.wl-pane').isVisible(), false, 'the act of a row does not open it');
  await page.locator('[data-open="plan0"]').click();
  await page.locator('[data-do=edit]').click();
  await page.locator('[name=name]').fill('Half a name');
  await page.waitForTimeout(2300);
  assert.equal(await page.locator('[name=name]').inputValue(), 'Half a name');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[name=name]').inputValue(), 'Half a name');
  await page.locator('[data-sc=cancel]').click();
  await page.locator('[data-do=more]').click();
  await page.locator('.menu .danger').click();
  await page.locator('#toast button').waitFor();
  assert.equal(served.sent.at(-1)?.path, 'schedules/plan0/remove');
  await page.locator('#toast button').click();
  await page.waitForTimeout(150);
  assert.equal(served.sent.at(-1)?.path, 'schedules/plan0/restore');
  await context.close();
  const alone = await open(browser, 'desktop', 1, 'schedules', 'en', load => { load.binned.push({ ...load.schedules[0], trashedAt: new Date().toISOString() } as never); load.schedules.length = 0; });
  assert.deepEqual([await alone.page.locator('.sc .empty').count(), await alone.page.locator('[data-clear]').count(), await alone.page.locator('[data-show=trash]').isVisible()], [1, 0, true], 'only the trash has something: the list is empty, not filtered');
  await alone.context.close();
  const bin = await open(browser, 'phone', 1, 'schedules?show=trash', 'zh-CN', load => { load.binned.push({ ...load.schedules.pop()!, trashedAt: new Date(Date.now() - 86_400_000).toISOString() } as never); });
  await bin.page.locator('.wl-table [data-open]').click();
  await bin.page.locator('.wl-pane [data-do=purge]').click();
  await bin.page.locator('.dialog .danger').waitFor();
  await bin.page.screenshot({ path: join(out, 'schedule-trash-phone.png') });
  assert.equal(bin.served.sent.length, 0);
  await bin.page.locator('.dialog .danger').click();
  await bin.page.waitForTimeout(150);
  assert.equal(bin.served.sent.at(-1)?.path, 'schedules/plan5/purge');
  await bin.context.close();
};

Object.assign(jobs, settingsJobs({ open, fits, say, out }), searchJobs({ open, fits, say, out }), downloadJobs({ open, fits, say, out }));

const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const queue = Object.entries(jobs).filter(([name]) => !only.length || only.some(word => name.includes(word))), lines: string[] = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const [name, work] = job;
    try { const line = await work(browser); if (line) lines.push(line); else lines.push(`${name}: ok`); }
    catch (error) { problems.push(`${name}: ${(error as Error).message.split('\n').slice(0, Number(process.env.LINES_OF ?? 6)).join(' ')}`); }
  }
}));
await browser.close();
console.log(lines.sort().join('\n'));
console.log(out);
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'Every page keeps to its budget');
process.exit(problems.length ? 1 : 0);
