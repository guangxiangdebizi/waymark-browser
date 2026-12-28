import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Chrome ends a service worker that nobody needs and starts it with the next visit. While a client is attached the new one
// waits to be let go, and the page of its site waits for it.
const WORKER = `const own = async () => JSON.stringify({ cores: navigator.hardwareConcurrency, agent: navigator.userAgent, languages: navigator.languages,
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone, hints: await navigator.userAgentData?.getHighEntropyValues(['platformVersion', 'architecture', 'model']) });
  self.addEventListener('fetch', event => { if (new URL(event.request.url).pathname === '/own') event.respondWith(own().then(text => new Response(text))); });`;
const PAGE = "<script>navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => { document.title = 'ready'; });</script>";

test('a service worker that was stopped answers the next visit, with the same persona', { timeout: 120_000 }, async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('chromium', process.env.WAYMARK_CHROME) ? 'chromium' as const : undefined;
  if (!engine) { t.skip('No Chrome on this host'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-worker-'));
  const server = createServer((request, response) => {
    const script = request.url === '/worker.js';
    response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    response.end(script ? WORKER : request.url === '/' ? PAGE : '<title>other</title>');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo, site = `http://localhost:${port}`, elsewhere = `http://127.0.0.1:${port}/other`;
  const config = { mode: 'desktop', network: { checkEgress: false }, browser: { userDataDir: root, headless: true, executablePath: process.env.WAYMARK_CHROME }, profiles: { p: { engine, geo: 'JP' } } } as unknown as AppConfig;
  const start = async () => {
    const pool = new ExternalEnginePool(config, async () => 0), page = await pool.openPage('p', engine, () => undefined), cdp = await page.context().newCDPSession(page);
    const worker = async () => (await cdp.send('Target.getTargets')).targetInfos.find(({ type, url }) => type === 'service_worker' && url.startsWith(site));
    const visit = async () => {
      const reply = await page.goto(`${site}/own`, { timeout: 15_000 });
      assert.ok(reply?.fromServiceWorker());
      return JSON.parse(await reply.text());
    };
    return { pool, page, cdp, worker, visit };
  };
  let browser = await start();
  try {
    const { page, cdp, worker, visit } = browser;
    await page.goto(site);
    await page.waitForFunction(() => document.title === 'ready');
    const first = await visit();
    assert.deepEqual([first.zone, first.languages[0]], ['Asia/Tokyo', 'ja-JP']);
    // The zone is left out here: a page of the same site that is just going away can take it along for a moment.
    const { zone, ...lasting } = first;
    for (let round = 0; round < 3; round++) {
      await page.goto(elsewhere);
      await cdp.send('Target.closeTarget', { targetId: (await worker())!.targetId });
      while (await worker()) await page.waitForTimeout(20);
      const { zone: _now, ...again } = await visit();
      assert.deepEqual(again, lasting);
    }
    // The browser was closed, and the tab shows another site: the worker starts in a process that has no page yet.
    await browser.pool.closeProfile();
    browser = await start();
    await browser.page.goto(elsewhere);
    assert.deepEqual(await browser.visit(), { ...lasting, zone });
  } finally {
    await browser.pool.closeProfile();
    server.close();
    removeDir(root);
  }
});
