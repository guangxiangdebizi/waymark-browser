// #338 in the real desktop: several Waymarks of one computer, one window. What a person sees is taken from each process
// (fixtures/desktopStart.cjs), the switcher is used as a person uses it, and work goes on where the window is not.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { answers, close, command, endAll, gone, newData, ready, root, start, watch, type Data } from './fixtures/desktopStart.js';
import { servePages, sleep, until } from './fixtures/electronApp.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-shared-window');
mkdirSync(out, { recursive: true });
const home = join(root, 'home'), browsers: Browser[] = [];
after(async () => { for (const browser of browsers) await browser.close().catch(() => undefined); await endAll(); });
const env = (data: Data, more = {}) => ({ WAYMARK_HOME: home, WAYMARK_PORT: String(data.port), TEST_ICONS: join(root, 'icons'), WAYMARK_LANG: 'zh-CN', ...more });
const BY_ITSELF = { WAYMARK_ROLLOUT_BACKGROUND: '1' };

/** As scripts/upgrade_windows.py leaves an instance. */
async function instance(name?: string): Promise<Data> {
  const data = await newData(), folder = join(home, 'instances', String(data.port));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'config.json'), '{}');
  if (name) { const file = join(home, 'instance-names.json'); let names = {}; try { names = JSON.parse(readFileSync(file, 'utf8')); } catch { /* the first one */ } writeFileSync(file, JSON.stringify({ ...names, [data.port]: name })); }
  return data;
}
/** The window's own page, and the pages in it. */
async function inside(data: Data): Promise<{ shell: Page; page(match: (url: string) => boolean): Promise<Page> }> {
  const [port] = readFileSync(join(data.directory, 'profile', 'DevToolsActivePort'), 'utf8').split(/\r?\n/), browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  browsers.push(browser);
  const page = (match: (url: string) => boolean) => until('a page', () => browser.contexts().flatMap(context => context.pages()).find(one => match(one.url())));
  return { shell: await page(url => url.includes('agent-shell=1')), page };
}
let calls = 0;
async function call(data: Data, name: string, args: object): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${data.port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/0.29-test', 'x-waymark-session': 'e2e' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++calls, method: 'tools/call', params: { name, arguments: args } }) });
  const body: string = JSON.parse((await response.text()).split('\n').find(line => line.startsWith('data:'))!.slice(5)).result.content[0].text;
  return JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED')));
}
const rows = (shell: Page) => shell.locator('#menu-pop .in-row');
/** The bar and its menu, light and dark: nothing runs out of the window, and the tabs keep their room. */
async function looks(shell: Page, name: string): Promise<void> {
  for (const theme of ['light', 'dark'] as const) {
    await shell.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await sleep(300); // colours change slowly
    await shell.screenshot({ path: join(out, `${name}-${theme}.png`) });
  }
  await shell.evaluate(() => { delete document.documentElement.dataset.theme; });
  assert.deepEqual(await shell.evaluate(() => [
    ...[...document.querySelectorAll('#brand,#instance,#menu-pop,#menu-pop button,#new-tab-group,#all-tabs')].filter(el => (el as HTMLElement).checkVisibility()).filter(el => { const box = el.getBoundingClientRect(); return box.left < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1 || box.width < 8; }).map(el => `${el.id || el.className} is cut off`),
    ...(document.querySelector('#brand')!.getBoundingClientRect().right > document.querySelector('#tabs-viewport')!.getBoundingClientRect().left + 1 ? ['the name lies over the tabs'] : [])
  ]), [], name);
}

test('#338: the Waymarks of a computer are one window that shows now this one and now that one', { skip: process.platform !== 'win32' && 'only Windows puts a window away without its pages noticing' }, async () => {
  const work = await instance('公司账号'), other = await instance('采集'), third = await instance();
  const [one, two] = [start(work, { env: env(work, BY_ITSELF) }), start(other, { env: env(other, BY_ITSELF) })];
  await Promise.all([ready(work, one.child), ready(other, two.child)]);
  const site = await servePages({ '/': '<title>Work</title><button id=go onclick="this.textContent=Number(this.textContent)+1">0</button>' });
  try {
    await sleep(2500);
    assert.deepEqual([one.windows().includes('seen'), two.windows().includes('seen')], [false, false], 'nobody asked for a window');

    // The person opens the first one from its icon, and puts it where they want it.
    assert.equal(await gone(start(work, { env: env(work) }).child), 0);
    await until('the window', () => one.sees());
    assert.equal(one.last()!.taskbar, true);
    const place = { x: 40, y: 30, width: 940, height: 660 };
    one.move(place);
    await until('the place to be kept', () => { try { return JSON.parse(readFileSync(join(home, 'window.json'), 'utf8')).width === place.width; } catch { return false; } });
    const first = await inside(work);
    await first.shell.locator('#instance').waitFor();
    assert.equal((await first.shell.locator('#instance').innerText()).trim(), '公司账号');
    await looks(first.shell, 'bar');
    await first.shell.locator('#instance').click();
    await rows(first.shell).nth(2).waitFor();
    assert.deepEqual(await rows(first.shell).locator('.in-t b').allInnerTexts(), [work, other, third].sort((a, b) => a.port - b.port).map(data => ({ [work.port]: '公司账号', [other.port]: '采集' })[data.port] ?? `端口 ${data.port}`));
    assert.match(await rows(first.shell).filter({ hasText: '端口' }).innerText(), /没在运行 · 点一下启动/);
    await looks(first.shell, 'menu');

    // Another one takes the place.
    await rows(first.shell).filter({ hasText: '采集' }).click();
    await until('the other one to have the window', () => two.sees() && !one.sees());
    assert.deepEqual(two.last()!.bounds, place, 'at the same place');
    const second = await inside(other);
    await until('its own name', async () => (await second.shell.locator('#instance').innerText()).trim().startsWith('采集'));

    // The first one works on, and its pages do not notice.
    const tab = await call(work, 'tabs', { action: 'new', url: `${site.url}/` }), page = await first.page(url => url === `${site.url}/`);
    for (let n = 1; n <= 3; n++) { assert.equal((await call(work, 'act', { page: tab.id, kind: 'click', selector: '#go' })).outcome, 'observed'); assert.equal(await page.locator('#go').innerText(), String(n)); }
    assert.deepEqual(await page.evaluate(`(async () => { const from = performance.now(); for (let i = 0; i < 30; i++) await new Promise(requestAnimationFrame); return [performance.now() - from < 1500, document.visibilityState, performance.getEntriesByType('paint').length > 0]; })()`), [true, 'visible', true]);
    assert.ok((await call(work, 'screenshot', { page: tab.id })).bytes > 500);
    assert.equal(one.sees(), false);

    // A long name in the smallest window leaves the tabs their room.
    const long = 'Kundendienst für alle Marken und Länder', name = async (text: string) => { await fetch(`http://127.0.0.1:${other.port}/api/instances/${other.port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: text }) }); await until('the name', async () => (await second.shell.locator('#instance').innerText()).trim().startsWith(text.slice(0, 5)), 8000); };
    await name(long);
    two.move({ ...place, width: 900 });
    await second.shell.waitForFunction(() => innerWidth <= 900);
    await looks(second.shell, 'long');
    await name('采集');
    two.move(place);

    // Something there waits for the person, and the window says so.
    await call(work, 'request_human_help', { kind: 'other', reason: 'Look at this', page: tab.id });
    await until('the number of what waits', async () => (await second.shell.locator('#instance .count').innerText().catch(() => '')) === '1', 6000);
    await looks(second.shell, 'waits');

    // One that does not run is started from the list, and comes to the same place.
    const seen = join(third.directory, 'seen-launch.jsonl'), [electron, ...args] = command(), lines = { ...env(third, BY_ITSELF), WAYMARK_CONFIG: third.config, WAYMARK_INPROCESS: '1', TEST_SEEN: seen };
    writeFileSync(join(home, 'instances', String(third.port), 'launch.cmd'), ['@echo off', 'setlocal', `cd /d "${process.cwd()}"`, 'set "ELECTRON_RUN_AS_NODE="', ...Object.entries(lines).map(([name, value]) => `set "${name}=${value}"`), `"${electron}" ${args.map(arg => `"${arg}"`).join(' ')} > NUL 2>&1 < NUL`, ''].join('\r\n'));
    const launched = watch(seen);
    await second.shell.locator('#instance').click();
    await rows(second.shell).filter({ hasText: '端口' }).click();
    await until('a word about it', async () => /正在启动/.test(await second.shell.locator('#instance').innerText()));
    await looks(second.shell, 'starting');
    await until('the started one to have the window', () => launched.sees() && !two.sees(), 60_000);
    assert.deepEqual(launched.last()!.bounds, place);
    await until('it to be ready', () => answers(third), 60_000);
    assert.equal(launched.windows().filter(what => what === 'seen').length, 1, 'it came once');

    // The list in the console does the same while it is open in the window, and it goes to the same part of the console there.
    const last = await inside(third);
    await last.shell.evaluate(() => (window as any).agentShell.openConsole('schedules'));
    const consolePage = await last.page(url => url.startsWith(`http://127.0.0.1:${third.port}/home#/schedules`));
    await consolePage.locator('button.brand').click();
    await consolePage.locator('.in-row', { hasText: '公司账号' }).click();
    await until('the first one to be back', () => one.sees() && !launched.sees());
    await first.page(url => url.startsWith(`http://127.0.0.1:${work.port}/home#/schedules`));
    assert.deepEqual(one.last()!.bounds, place);

    // Closing the window ends none of them: nobody started these by hand but the third, which is out of sight.
    one.person('close');
    await until('the window to go', () => !one.sees());
    await until('the one the person started to be there', () => launched.sees());
    launched.person('close');
    await until('it to end', async () => !await answers(third));
    assert.deepEqual([one.sees(), two.sees(), await answers(work), await answers(other)], [false, false, true, true]);
  } finally {
    site.server.closeAllConnections(); site.server.close();
    if (await answers(third)) await fetch(`http://127.0.0.1:${third.port}/api/restart/quit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': '1' }, body: '{"force":true}' }).catch(() => undefined);
  }
  await close(work, one.child);
  await close(other, two.child);
});
