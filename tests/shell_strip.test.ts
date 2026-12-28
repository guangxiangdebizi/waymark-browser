import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';

const { pageCatalog } = createRequire(import.meta.url)('../src/app/shell/i18n.cjs') as { pageCatalog(locale: string): unknown };
const TYPES: Record<string, string> = { '.html': 'text/html', '.css': 'text/css' };

async function loadShell(page: Page) {
  // The window's own page, with pending replies unless the test supplies one.
  await page.route('http://shell.test/**', route => {
    const name = new URL(route.request().url()).pathname;
    return route.fulfill({ body: readFileSync(join('src/app/shell', name)), contentType: `${TYPES[extname(name)] ?? 'text/javascript'}; charset=utf-8` });
  });
  await page.addInitScript(`globalThis.WaymarkCatalog = ${JSON.stringify(pageCatalog('en'))};
    globalThis.heard = {};
    globalThis.agentShell = new Proxy({}, { get: (shell, name) => shell[name] ?? (name.startsWith('on') ? listener => { heard[name] = listener; } : () => new Promise(() => {})) });`);
  await page.goto('http://shell.test/index.html');
}

test('#362 the window changes its size and the pointer crosses the strip before the first tabs are there', async () => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 700 } }), errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await loadShell(page);
    const strip = (await page.locator('#strip').boundingBox())!;
    await page.setViewportSize({ width: 1000, height: 640 });
    await page.mouse.move(strip.x + 300, strip.y + strip.height / 2);
    await page.mouse.move(strip.x + 300, strip.y + strip.height + 200);
    await page.waitForTimeout(600); // the strip lets go a moment after the pointer has left
    assert.deepEqual(errors, []);

    const tab = (id: number, title: string, active = false) => ({ id, title, url: `https://${title}.test/`, active, owner: 'user' });
    await page.evaluate(`heard.onTabs(${JSON.stringify([tab(1, 'one'), tab(2, 'two', true)])})`);
    assert.deepEqual(await page.locator('#tabs .tab .title').allTextContents(), ['one', 'two']);
    assert.equal(await page.locator('#tabs .tab.active .title').textContent(), 'two');
    assert.equal((await page.locator('#all-tabs .n').textContent()), '2');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('the shell only reports a takeover or a handback that the runtime accepted', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await loadShell(page);
  await page.evaluate(`heard.onTabs([{ id: 1, taskId: 'task', title: 'Review', url: 'https://example.test/', owner: 'agent', active: true }]);
    heard.onApiEvent({ type: 'task', data: { id: 'task', name: 'Review', status: 'working' } });
    heard.onWork([{ tabId: 1, acting: true, locked: true }]);
    agentShell.takeover = async () => false;`);
  const button = page.locator('#workbar [data-takeover]'), toast = page.locator('#toast');
  await button.click();
  assert.equal(await button.getAttribute('data-takeover'), 'on');
  assert.ok(await page.locator('#workbar .lock').isVisible());
  assert.match(await toast.innerText(), /failed/i);

  // An accepted reply can arrive before the list of active holds.
  await page.evaluate('agentShell.takeover = async () => true');
  await button.click();
  assert.match(await toast.innerText(), /taken over/i);
  await page.evaluate('heard.onWork([{ tabId: 1, takenOver: true }])');
  await page.locator('#workbar [data-takeover="off"]').waitFor();
  await page.evaluate('agentShell.takeover = async () => false');
  await button.click();
  assert.equal(await button.getAttribute('data-takeover'), 'off');
  assert.match(await toast.innerText(), /failed/i);

  // A task-wide hold can outlive a successful handback of this one tab.
  await page.evaluate('agentShell.takeover = async tabId => { heard.onWork([{ tabId, takenOver: true }]); return true; }');
  await button.click();
  assert.equal(await button.getAttribute('data-takeover'), 'off');
  assert.doesNotMatch(await toast.innerText(), /handed back/i);
  await page.evaluate('agentShell.takeover = async () => { heard.onWork([]); return true; }');
  await button.click();
  await page.locator('#workbar [data-takeover="on"]').waitFor();
  assert.match(await toast.innerText(), /handed back/i);

  await page.evaluate(`agentShell.takeover = async tabId => {
    heard.onTabs([{ id: 2, title: 'Another page', url: 'https://example.test/other', owner: 'user', active: true }]);
    heard.onWork([{ tabId, takenOver: true }]);
    return true;
  };`);
  await button.click();
  assert.doesNotMatch(await toast.innerText(), /taken over/i);
});
