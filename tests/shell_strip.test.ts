import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';

const { pageCatalog } = createRequire(import.meta.url)('../src/app/shell/i18n.cjs') as { pageCatalog(locale: string): unknown };
const TYPES: Record<string, string> = { '.html': 'text/html', '.css': 'text/css' };

test('#362 the window changes its size and the pointer crosses the strip before the first tabs are there', async () => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 700 } }), errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    // The window's own page, with a shell (preload.cts) that has every question and answers none.
    await page.route('http://shell.test/**', route => {
      const name = new URL(route.request().url()).pathname;
      return route.fulfill({ body: readFileSync(join('src/app/shell', name)), contentType: `${TYPES[extname(name)] ?? 'text/javascript'}; charset=utf-8` });
    });
    await page.addInitScript(`globalThis.WaymarkCatalog = ${JSON.stringify(pageCatalog('en'))};
      globalThis.heard = {};
      globalThis.agentShell = new Proxy({}, { get: (_shell, name) => name.startsWith('on') ? listener => { heard[name] = listener; } : () => new Promise(() => {}) });`);
    await page.goto('http://shell.test/index.html');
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
