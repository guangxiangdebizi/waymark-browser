import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { Uploads } from '../src/browser/media/Uploads.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { withCallSignal } from '../src/core/callSignal.js';
import { removeDir } from './fixtures/removeDir.js';

/** Each button makes its own file input `data-delay` ms after a click, as a cover picker does. */
const PAGE = `<!doctype html><title>picker</title>
  <button id="now" data-delay="0">Pick now</button>
  <button id="late" data-delay="550">Pick later</button>
  <button id="other" data-delay="1200">Pick another</button>
  <button id="never">Nothing</button>
  <script>
    window.clicks = {}; window.selected = [];
    for (const button of document.querySelectorAll('button')) button.onclick = () => {
      clicks[button.id] = (clicks[button.id] || 0) + 1;
      if (button.dataset.delay === undefined) return;
      setTimeout(() => {
        const input = document.createElement('input');
        input.type = 'file';
        input.onchange = () => selected.push(button.id + ':' + Array.from(input.files, f => f.name).join());
        input.click();
      }, Number(button.dataset.delay));
    };
  </script>`;

let dir: string, file: string, server: Server, site: string, runtime: BrowserRuntime;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wm-158-'));
  file = join(dir, 'cover.png');
  writeFileSync(file, 'x');
  server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  site = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20, actionTimeoutMs: 3000 });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  config.uploads = { allowedRoots: [dir] };
  runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));
});

after(async () => {
  await runtime.close();
  server.closeAllConnections();
  server.close();
  try { removeDir(dir); } catch { /* files may still be held */ }
});

async function open(): Promise<{ id: number; page: Page }> {
  const { id } = await runtime.tabs('new', undefined, site) as { id: number };
  return { id, page: await runtime.getPage(id) };
}
const state = (page: Page) => page.evaluate('({ clicks, selected })') as Promise<{ clicks: Record<string, number>; selected: string[] }>;
/** The change event follows the reply to setFiles. */
const settled = (page: Page, count: number) => page.waitForFunction(`selected.length >= ${count}`, undefined, { timeout: 2000 }).then(() => state(page));
const listeners = (page: Page) => (page as unknown as { listenerCount(name: string): number }).listenerCount('filechooser');

for (const button of ['now', 'late']) for (const by of ['query', 'ref']) {
  test(`#158: a picker opened by #${button} takes the file through a ${by}, with one click and one selection`, async () => {
    const { id, page } = await open();
    let choosers = 0;
    page.on('filechooser', () => { choosers++; });
    if (by === 'query') await runtime.upload(id, undefined, [file], { selector: `#${button}` });
    else {
      const snap = await runtime.snapshot(id) as { refs: Record<string, { name: string }> };
      const ref = Object.entries(snap.refs).find(([, info]) => info.name === (button === 'now' ? 'Pick now' : 'Pick later'))![0];
      await runtime.upload(id, ref, [file]);
    }
    const { clicks, selected } = await settled(page, 1);
    assert.deepEqual({ clicks, selected, choosers }, { clicks: { [button]: 1 }, selected: [`${button}:cover.png`], choosers: 1 });
    await runtime.tabs('close', id);
  });
}

/** Uploads on its own, with a click that takes no time, so the budget is what is measured. */
function direct(page: Page, picker: Uploads) {
  return async (selector: string, options: { owner?: string; timeout?: number; signal?: AbortSignal; guard?: () => void; paths?: string[] } = {}) => {
    const box = (await page.locator(selector).boundingBox())!;
    const hit = { kind: 'click' as const, x: box.x + box.width / 2, y: box.y + box.height / 2, label: selector };
    await withCallSignal(options.signal, () => picker.selectResolved(page, options.owner ?? 'a', options.paths ?? [file], hit, options.timeout ?? 3000, options.guard ?? (() => {}), pt => page.mouse.click(pt.x, pt.y)));
  };
}

test('#158: a button that opens no picker fails when the budget is spent and leaves no listener or picker behind', async () => {
  const { id, page } = await open();
  const picker = new Uploads(), upload = direct(page, picker), started = Date.now();
  await assert.rejects(upload('#never', { timeout: 800 }), /did not open a file chooser/);
  const took = Date.now() - started;
  assert.ok(took >= 750 && took < 2500, `${took} ms`);
  assert.equal(listeners(page), 0);
  await assert.rejects(picker.select(page, 'a', [file], undefined, 500, () => {}), /No file chooser is pending/);
  await runtime.tabs('close', id);
});

test('#158: a late picker of a cancelled upload goes to no later upload, of this owner or another', async () => {
  const { id, page } = await open();
  const picker = new Uploads(), upload = direct(page, picker), cancel = new AbortController();
  // Slower pickers than elsewhere, so that a busy computer has a second to notice the caller leave.
  await page.evaluate("document.querySelector('#late').dataset.delay = 1500; document.querySelector('#other').dataset.delay = 2500;");
  setTimeout(() => cancel.abort(new Error('caller left')), 150);
  const started = Date.now();
  await assert.rejects(upload('#late', { signal: cancel.signal }), /caller left/);
  assert.ok(Date.now() - started < 1400, 'a cancelled call does not wait for the picker');
  assert.equal(listeners(page), 0);
  // The abandoned picker opens while the next request is under way: it would be the first one that request sees.
  await upload('#other', { owner: 'b', timeout: 6000 });
  assert.deepEqual((await settled(page, 1)).selected, ['other:cover.png']);
  await page.waitForTimeout(300);
  assert.deepEqual(await state(page), { clicks: { late: 1, other: 1 }, selected: ['other:cover.png'] });
  await runtime.tabs('close', id);
});

test('#158: an ordinary click during that time is not held up, and does not own the late picker', async () => {
  const { id, page } = await open();
  const picker = new Uploads(), upload = direct(page, picker), cancel = new AbortController();
  setTimeout(() => cancel.abort(new Error('caller left')), 100);
  await assert.rejects(upload('#late', { signal: cancel.signal }), /caller left/);
  const started = Date.now();
  const { chooser } = await picker.intercept(page, 'b', () => page.click('#never'), 900);
  assert.ok(Date.now() - started < 1800);
  assert.equal(chooser, undefined);
  await assert.rejects(picker.select(page, 'b', [file], undefined, 500, () => {}), /No file chooser is pending/);
  assert.deepEqual((await state(page)).selected, []);
  await runtime.tabs('close', id);
});

test('#158: a request that loses the tab while it waits hands nothing over; a closed tab ends the wait', async () => {
  const { page } = await open();
  const picker = new Uploads(), upload = direct(page, picker);
  let lost = false;
  setTimeout(() => { lost = true; }, 200);
  const started = Date.now();
  // The slowest picker, so that a busy computer has a second to notice.
  await assert.rejects(upload('#other', { guard: () => { if (lost) throw new Error('taken over'); } }), /taken over/);
  assert.ok(Date.now() - started < 1150, 'the wait ends when the tab is lost, not when the picker comes');
  await page.waitForTimeout(1300);
  assert.deepEqual((await state(page)).selected, []);
  setTimeout(() => { void page.close(); }, 200);
  const closing = Date.now();
  await assert.rejects(upload('#never', { timeout: 20_000 }), /went away/);
  assert.ok(Date.now() - closing < 9_000);
  assert.equal(listeners(page), 0);
});

test('#158: too many files for the picker are refused, and its owner can still complete it with one', async () => {
  const { id, page } = await open();
  const picker = new Uploads(), upload = direct(page, picker);
  await assert.rejects(upload('#late', { paths: [file, file] }), /only one file/);
  await assert.rejects(picker.select(page, 'b', [file], undefined, 500, () => {}), /No file chooser is pending/);
  await picker.select(page, 'a', [file], undefined, 500, () => {});
  assert.deepEqual(await settled(page, 1), { clicks: { late: 1 }, selected: ['late:cover.png'] });
  await runtime.tabs('close', id);
});

test('#158: the budget of a request covers what ran before its click', async () => {
  const { id, page } = await open();
  const picker = new Uploads(), started = Date.now();
  await assert.rejects(picker.selectResolved(page, 'a', [file], { kind: 'click', x: 1, y: 1, label: '' }, 1500, () => {}, async () => {}, started - 1200), /did not open/);
  assert.ok(Date.now() - started < 1000);
  await runtime.tabs('close', id);
});
