import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { PLACE_NAMES, serveEveryPage } from './fixtures/consolePages.js';

// How the pages of the console share the window with the menu and the dock (src/app/shell/console-frame.js). Run it with a
// word to do only the jobs whose name has it.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-layout');
mkdirSync(out, { recursive: true });
const only = process.argv.slice(2), problems: string[] = [];
const say = (where: string, ok: unknown, what: string) => { if (!ok) problems.push(`${where}: ${what}`); };
const touches = (width: number) => width < 1000;

interface Way { width: number; height?: number; language?: string; dock?: number; ui?: Record<string, string>; touch?: boolean }
async function open(browser: Browser, { width, height = width < 700 ? 844 : 1000, language = 'zh-CN', dock = 0, ui = {}, touch = touches(width) }: Way) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch, locale: language }), page = await context.newPage(), where = [width, language, dock ? `dock ${dock}` : ''].filter(Boolean).join(' ');
  page.setDefaultTimeout(10_000);
  page.on('pageerror', error => say(where, false, `script error: ${error.message}`));
  await page.addInitScript('globalThis.__name = value => value');
  const { load, served } = await serveEveryPage(page, language);
  Object.assign(load.ui, ui);
  await page.goto('http://waymark.test/home');
  await settled(page);
  if (dock) await page.evaluate(wide => (window as any).WaymarkDock.open(wide), dock);
  return { page, context, load, served, where };
}
const settled = (page: Page) => page.waitForFunction(() => { const view = document.querySelector('#view'); return Boolean(view?.children.length) && !view!.querySelector('.skeleton'); });
async function go(page: Page, at: string): Promise<void> {
  await page.evaluate(hash => { location.hash = '#/none'; location.hash = hash; }, `#/${at === 'home' ? '' : at}`);
  await settled(page);
  await page.waitForTimeout(60);
}

/** Another size of the window, and the page has heard of it: that comes with a frame. */
async function resize(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise<void>(done => { requestAnimationFrame(() => { requestAnimationFrame(() => { done(); }); }); }));
}

const jobs: Record<string, (browser: Browser) => Promise<string | void>> = {};
jobs['dock: beside the page as long as that keeps what it needs, else over it, and gone when it is closed'] = async browser => {
  const { page, context } = await open(browser, { width: 1440 });
  const seen = () => page.evaluate(() => { const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect(), { over, root } = (window as any).WaymarkDock; return { over, hidden: root.hidden as boolean, dock: Math.round(box('#dock').width), at: Math.round(box('#dock').left), main: Math.round(box('#main').width), page: Math.round(box('#main').right) }; });
  const whole = await seen();
  assert.deepEqual([whole.hidden, whole.over, whole.dock], [true, false, 0]);
  await page.evaluate(() => { const { open, root } = (window as any).WaymarkDock; open(420); root.textContent = 'here'; });
  const beside = await seen();
  assert.deepEqual([beside.over, beside.dock, beside.at, beside.page], [false, 420, 1020, 1020]);
  await page.evaluate(() => (window as any).WaymarkDock.open(480));
  assert.deepEqual([(await seen()).dock, (await seen()).page], [480, 960], 'the page follows its width');
  // It stays in sight while the page scrolls, and other pages have it too.
  await go(page, 'agents');
  await page.evaluate(() => scrollTo(0, 400));
  assert.deepEqual(await page.evaluate(() => { const box = document.querySelector('#dock')!.getBoundingClientRect(); return [Math.round(box.top), Math.round(box.height)]; }), [0, 1000]);
  await resize(page, 900, 800);
  const over = await seen();
  assert.deepEqual([over.over, over.dock, over.at], [true, 480, 420]);
  assert.equal(over.page, 900, 'and the page has all of its room');
  await resize(page, 390, 800);
  assert.deepEqual([(await seen()).over, (await seen()).dock], [true, 390], 'the whole screen of a phone');
  // A keyboard takes the lower part of the view and leaves the window as it is: the dock ends above it.
  const height = (view: number) => page.evaluate(tall => { Object.defineProperty(visualViewport!, 'height', { configurable: true, value: tall }); visualViewport!.dispatchEvent(new Event('resize')); return Math.round(document.querySelector('#dock')!.getBoundingClientRect().bottom); }, view);
  assert.deepEqual([await height(460), await height(800)], [460, 800]);
  // A safety question stands on top of everything at the bottom, and its time runs out: what is written in the dock stays above it.
  const bottom = (asked: number, lost = false) => page.evaluate(([high, gone]) => { const root = document.documentElement; root.style.setProperty('--confirm-h', high + 'px'); root.toggleAttribute('data-lost', Boolean(gone)); return Math.round(document.querySelector('#dock')!.getBoundingClientRect().bottom); }, [asked, Number(lost)]);
  assert.deepEqual([await bottom(200), await bottom(0, true), await bottom(0)], [600, 800 - 84, 800], 'and above the line that says that Waymark does not answer');
  await resize(page, 900, 800);
  assert.deepEqual([await bottom(200), await bottom(0)], [800 - 236, 800]);
  await resize(page, 1440, 900);
  assert.deepEqual([(await seen()).over, (await seen()).dock], [false, 480]);
  await page.evaluate(() => (window as any).WaymarkDock.close());
  assert.deepEqual(await seen(), whole);
  await context.close();
};

jobs['lists: choosing a row moves none of them, so the next press hits the one it was meant for'] = async browser => {
  for (const width of [1280, 1024, 1920]) {
    const { page, context, where } = await open(browser, { width, touch: false });
    for (const list of ['schedules', 'network', 'tabs']) {
      await go(page, list);
      const places = () => page.locator('.wl-table [data-row]').evaluateAll(rows => rows.map(row => Math.round(row.getBoundingClientRect().top)));
      const before = await places(), boxes = page.locator('.wl-table [data-pick]');
      assert.ok(before.length > 2, `${where} ${list}`);
      // Two presses as quick as a hand makes them: the second goes to where the box was before the first.
      const second = (await boxes.nth(2).boundingBox())!;
      await boxes.nth(0).click();
      await page.mouse.click(second.x + second.width / 2, second.y + second.height / 2);
      assert.deepEqual(await boxes.evaluateAll(all => all.map(box => (box as HTMLInputElement).checked).slice(0, 3)), [true, false, true], `${where} ${list}`);
      assert.deepEqual(await places(), before, `${where} ${list}: the rows stay where they are`);
      const bar = await page.evaluate(() => { const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect(), own = box('.wl-picked'), row = box('.wl-table [data-row]'); return { over: own.bottom <= row.top + 1, inside: own.left >= box('.wl-table').left && own.right <= box('.wl-table').right + 1, all: Math.round(box('[data-pick-all]').width) > 0 }; });
      say(`${where} ${list}`, bar.over && bar.inside && bar.all, `the bar of the chosen stands over the names of the columns: ${JSON.stringify(bar)}`);
      // It stays with them while the list scrolls.
      await page.evaluate(() => scrollTo(0, 400));
      say(`${where} ${list}`, await page.evaluate(() => { const bar = document.querySelector('.wl-picked')!.getBoundingClientRect(), head = document.querySelector('.wl-h')!.getBoundingClientRect(); return Math.abs(bar.top - head.top) <= 1; }), 'the bar leaves the names of the columns when the list scrolls');
      await page.screenshot({ path: join(out, `picked-${width}-${list}.png`) });
      await page.locator('[data-bulk=none]').click();
      say(`${where} ${list}`, await page.locator('.wl-picked').isHidden(), 'the bar does not go');
    }
    await context.close();
  }
};

jobs['dialogs: what sends a form stands beside Cancel, and Enter sends it as well'] = async browser => {
  for (const width of [390, 1440]) {
    const { page, context, where, served } = await open(browser, { width });
    for (const [at, open_, form] of [['network', '新建账号', 'profile-create-form'], ['proxies', '添加', 'nw-add'], ['rules', '加一条', 'nr-form']] as const) {
      await go(page, at);
      await page.locator(`button:has-text("${open_}"),button[aria-label*="${open_}"],button[title*="${open_}"]`).filter({ visible: true }).first().click();
      const [cancel, send] = [page.locator('.dialog .acts button').nth(0), page.locator(`.dialog .acts [form=${form}]`)];
      const [a, b, box] = [await cancel.boundingBox(), await send.boundingBox(), await page.locator('.dialog').boundingBox()];
      say(`${where} ${form}`, a && b && box && Math.abs(a.y - b.y) < 2 && b.x - a.x - a.width < 12 && b.y + b.height <= box.y + box.height + 1, `the two are apart: ${JSON.stringify([a, b])}`);
      await page.screenshot({ path: join(out, `dialog-${width}-${form}.png`) });
      if (form === 'profile-create-form') {
        served.answers.set('POST profiles', () => ({ ok: true }));
        const sent = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/profiles'));
        await page.fill('#prof-new-label', 'shop');
        await page.keyboard.press('Enter');
        assert.deepEqual((await sent).postDataJSON(), { name: 'shop' });
        await page.locator('.dialog').waitFor({ state: 'detached' }).catch(() => undefined);
      }
      await page.keyboard.press('Escape');
    }
    await context.close();
  }
};

jobs['menu: a list, a rail or a bar, as the window has room and as somebody wants it'] = async browser => {
  const { page, context } = await open(browser, { width: 1440, touch: false });
  const seen = () => page.evaluate(() => {
    const nav = document.querySelector('#nav')!, box = nav.getBoundingClientRect(), fold = document.querySelector<HTMLElement>('#menu-fold')!, badge = document.querySelector('#nav-links a .badge')!.getBoundingClientRect(), icon = document.querySelector('#nav-links a svg')!.getBoundingClientRect(), word = document.querySelector('#nav-links a span')!.getBoundingClientRect();
    return { wide: Math.round(box.width), beside: word.left > icon.right, fold: fold.offsetWidth ? fold.getAttribute('aria-expanded') : null, waits: badge.width > 0 && badge.left >= box.left && badge.right <= box.right, kept: localStorage.getItem('waymark.menu') };
  });
  const fold = () => page.locator('#menu-fold').click();
  const list = { wide: 240, beside: true, fold: 'true', waits: true, kept: null }, rail = { wide: 96, beside: false, fold: 'false', waits: true, kept: null };
  assert.deepEqual(await seen(), list);
  await fold();
  assert.deepEqual(await seen(), { ...rail, kept: 'rail' });
  await page.reload();
  await settled(page);
  assert.deepEqual(await seen(), { ...rail, kept: 'rail' }, 'it stays folded');
  await fold();
  assert.deepEqual(await seen(), list, 'what the window would do by itself is no choice any more');
  await resize(page, 1024, 800);
  assert.deepEqual(await seen(), rail);
  await fold();
  assert.deepEqual(await seen(), { ...list, kept: 'full' });
  await fold();
  assert.deepEqual(await seen(), rail);
  await resize(page, 860, 800);
  assert.deepEqual([(await seen()).wide, (await seen()).fold], [860, null], 'a bar at the bottom has nothing to fold');
  // The dock takes the room from the menu before it takes it from the page.
  await resize(page, 1440, 800);
  await page.evaluate(() => (window as any).WaymarkDock.open(420));
  assert.deepEqual(await seen(), rail);
  await page.evaluate(() => (window as any).WaymarkDock.close());
  assert.deepEqual(await seen(), list);
  await context.close();
};
const LANGUAGES = ['zh-CN', 'zh-TW', 'en', 'de', 'es', 'fr', 'ja', 'ko', 'pt'];
jobs['menu: every name is whole on the rail, in every language'] = async browser => {
  // The outer job queue already runs browsers side by side. Do not create an additional page per locale at once.
  for (const language of LANGUAGES) {
    const { page, context, where } = await open(browser, { width: 1024, height: 768, language, touch: true });
    for (const cut of await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#nav-links a>span:first-of-type')].filter(name => name.scrollWidth > name.clientWidth + 1 || name.scrollHeight > name.clientHeight + 2 || name.getClientRects().length > 2).map(name => name.textContent))) say(where, false, `the name is cut: ${cut}`);
    const nav = await page.evaluate(() => { const box = document.querySelector('#nav')!; return { more: box.scrollHeight - box.clientHeight, small: [...box.querySelectorAll<HTMLElement>('a,button')].filter(one => one.offsetWidth && (one.offsetHeight < 44 || one.offsetWidth < 44)).map(one => one.textContent!.trim() || one.id) }; });
    say(where, nav.more <= 0, `the menu is ${nav.more} px higher than a tablet lying down`);
    say(where, !nav.small.length, `smaller than a finger: ${nav.small}`);
    await page.screenshot({ path: join(out, `rail-${language}.png`), clip: { x: 0, y: 0, width: 420, height: 768 } });
    await context.close();
  }
};

// Test every destination from the same navigation registry. Checking only the window misses an overflow
// that the dock or the scrolling element clips before it reaches the document.
jobs['dialogs: the answers stay in sight in a low window, and the last line of the text can be read'] = async browser => {
  const long: string[] = [];
  for (const [width, at, opener] of [[390, 'agents', '[data-act="client-generic"]'], [390, 'rules', '[data-do="edit"]'], [1280, 'rules', '[data-do="edit"]'], [390, 'automations', '[data-rc="setup"]'], [1280, 'automations', '[data-rc="setup"]']] as const) {
    const { page, context, where } = await open(browser, { width, height: 600, language: 'en' });
    try {
      await go(page, at);
      await page.locator(opener).first().click();
      const dialog = page.locator('.layer .dialog'), acts = dialog.locator('> .acts'), tag = `${where} ${at}`;
      const look = async (when: string) => {
        const [box, said] = await Promise.all([dialog.boundingBox(), acts.boundingBox()]);
        say(tag, said!.y >= box!.y && said!.y + said!.height <= Math.min(box!.y + box!.height, 600) + 1, `${when} the answers are at ${Math.round(said!.y)} to ${Math.round(said!.y + said!.height)} of a dialog that ends at ${Math.round(box!.y + box!.height)}`);
      };
      await look('opened,');
      say(tag, await dialog.locator('.btn.primary').count() === await acts.locator('.btn.primary').count(), 'the way on is not among the answers');
      await page.screenshot({ path: join(out, `dialog-${width}-${at}.png`) });
      if (await dialog.evaluate(box => box.scrollHeight > box.clientHeight + 4)) long.push(tag);
      await dialog.evaluate(box => { box.scrollTop = box.scrollHeight; });
      await look('at the end,');
      const covered = await dialog.evaluate(box => box.querySelector(':scope > .acts')!.previousElementSibling!.getBoundingClientRect().bottom - box.querySelector(':scope > .acts')!.getBoundingClientRect().top);
      say(tag, covered <= 1, `the answers cover ${Math.round(covered)} px of the text at its end`);
      await page.screenshot({ path: join(out, `dialog-${width}-${at}-end.png`) });
    } finally { await context.close(); }
  }
  say('dialogs', long.length >= 3, `too few are longer than the window for this to say anything: ${long}`);
  return `${long.length} longer than the window`;
};
// The page of one automation of each kind is no place of its own, and is walked through like one.
const PAGES = [...PLACE_NAMES, ...['own.stock', 'own.orders', 'watch.prices', 'creators.works-tracker'].map(id => `automations?open=${id}`)];
const widths = [360, 390, 600, 820, 1024, 1280, 1440, 1920, 2560, 640];
for (const language of ['zh-CN', 'en', 'de']) for (const width of widths) {
  jobs[`pages ${width} ${language}`] = async browser => {
    const { page, context, where } = await open(browser, { width, language, ...(width === 640 ? { height: 600, touch: false } : {}) });
    try {
      if (width === 640) await page.addStyleTag({ content: 'html { font-size: 20px; }' });
      assert.ok(PLACE_NAMES.length && PLACE_NAMES.includes('home') && PLACE_NAMES.includes('automations'));
      for (const at of PAGES) {
        await go(page, at);
        for (const dock of [0, 420]) {
          // Lists update their columns in ResizeObserver after the dock has taken its share.
          await page.evaluate(wide => {
            const frame = (window as any).WaymarkDock;
            if (wide) frame.open(wide); else frame.close();
            return new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
          }, dock);
          const tag = `${where} ${at.replace('?open=', ' ')}${dock ? ' dock' : ''}`;
          const seen = await page.evaluate(() => {
            const view = document.querySelector<HTMLElement>('#view')!;
            const panes = [document.documentElement, document.querySelector<HTMLElement>('#main')!, view];
            const overflow = panes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => [node.id || node.tagName, node.scrollWidth - node.clientWidth]);
            const controls = [...view.querySelectorAll<HTMLElement>('.btn,button,.icon-btn,summary,input:not([type=checkbox],[type=radio]),select')].filter(node => node.offsetWidth && node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }));
            const details = (node: HTMLElement) => `${node.parentElement?.className}>${node.localName}.${node.classList[0]} ${node.offsetWidth}x${node.offsetHeight}`;
            const small = !matchMedia('(pointer:coarse)').matches ? [] : controls.filter(node => node.offsetWidth < 44 || node.offsetHeight < 44).map(details);
            const clipped = controls.filter(node => !node.matches('input, select') && (node.scrollHeight > node.clientHeight + 2 && getComputedStyle(node).overflowY === 'hidden' || node.scrollWidth > node.clientWidth + 2 && getComputedStyle(node).overflowX === 'hidden' && getComputedStyle(node).textOverflow !== 'ellipsis')).map(details);
            return { overflow, empty: !view.innerText.trim(), small: [...new Set(small)], clipped: [...new Set(clipped)] };
          });
          say(tag, !seen.empty, 'empty page');
          say(tag, !seen.overflow.length, 'overflow: ' + seen.overflow.join(', '));
          say(tag, !seen.small.length, 'touch: ' + seen.small.join(', '));
          say(tag, !seen.clipped.length, 'clipped: ' + seen.clipped.join(', '));
          if (process.env.WAYMARK_LAYOUT_PICTURES || seen.overflow.length || seen.clipped.length) await page.screenshot({ path: join(out, tag.replaceAll(' ', '-') + '.png') });
        }
      }
      return `${PAGES.length * 2} views`;
    } finally { await context.close(); }
  };
}

const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const queue = Object.entries(jobs).filter(([name]) => !only.length || only.some(word => name.includes(word))), lines: string[] = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const [name, work] = job;
    try { lines.push(`${name}: ${await work(browser) ?? 'ok'}`); }
    catch (error) { problems.push(`${name}: ${(error as Error).message.split('\n').slice(0, 14).join(' ')}`); }
  }
}));
await browser.close();
console.log(lines.sort().join('\n'));
console.log(out);
console.log(problems.length ? `PROBLEMS\n${problems.join('\n')}` : 'Every page fits the room it has');
process.exit(problems.length ? 1 : 0);
