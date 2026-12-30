import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Frame, Page } from 'playwright-core';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const until = async <T>(what: string, look: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(done => setTimeout(done, 25))) { const found = await look(); if (found) return found; }
  throw new Error(`timed out waiting for ${what}`);
};

// A frame of another site has a renderer of its own. When that one dies the page around it lives on, with what was typed in it.
test('the crash of an embedded frame costs the frame and not the tab', { timeout: 120_000 }, async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('chromium', process.env.WAYMARK_CHROME) ? 'chromium' as const : undefined;
  if (!engine) { t.skip('No Chrome on this host'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-frame-crash-'));
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    const { port } = server.address() as AddressInfo;
    response.end(request.url === '/' ? `<title>shop</title><input id="note"><iframe id="pay" src="http://localhost:${port}/pay"></iframe>` : request.url === '/pay' ? `<title>pay</title><p id="who">pay</p><iframe src="/inner"></iframe>` : `<p>${request.url}</p>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const config = { mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: root, headless: true, executablePath: process.env.WAYMARK_CHROME }, profiles: { p: { engine, geo: 'JP' } } } as unknown as AppConfig;
  const pool = new ExternalEnginePool(config, async () => 0);
  try {
    const page: Page = await pool.openPage('p', engine, () => undefined);
    let crashed = false;
    page.on('crash', () => { crashed = true; });
    await page.goto(`http://127.0.0.1:${port}/`);
    const pay = () => page.frames().find(frame => frame.url().endsWith('/pay') || frame.url().endsWith('/again'));
    const zone = (frame: Frame) => frame.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    for (let round = 0; round < 3; round++) {
      const frame = await until('the frame', pay);
      assert.equal(await zone(frame), 'Asia/Tokyo');
      await page.fill('#note', `typed ${round}`);
      const cdp = await page.context().newCDPSession(frame);
      void cdp.send('Page.crash').catch(() => undefined);
      await until('the frame to be gone', () => crashed || !page.frames().includes(frame));
      assert.equal(crashed, false, 'the page is not given up');
      assert.equal(await page.inputValue('#note'), `typed ${round}`, 'what was typed is there');
      assert.deepEqual(page.frames().map(item => new URL(item.url()).pathname), ['/']);
      await assert.rejects(frame.evaluate(() => 1), /detached|closed/i);
      // The page, or a person who reloads the frame, brings it back.
      await page.evaluate(address => { document.querySelector<HTMLIFrameElement>('#pay')!.src = address; }, `http://localhost:${port}/${round % 2 ? 'pay' : 'again'}`);
      const back = await until('the frame to come back', pay);
      await back.waitForLoadState('load');
      assert.equal(await back.evaluate(() => document.body.innerText.trim().length > 0), true);
      await until('the page to be itself', async () => await page.title() === 'shop');
    }
    assert.equal(crashed, false);
  } finally {
    await pool.closeProfile();
    server.closeAllConnections();
    server.close();
    removeDir(root);
  }
});
