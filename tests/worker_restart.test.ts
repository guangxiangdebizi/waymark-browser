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

const chromeHere = () => findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('chromium', process.env.WAYMARK_CHROME) ? 'chromium' as const : undefined;
const settings = (root: string, engine: string) => ({ mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: root, headless: true, executablePath: process.env.WAYMARK_CHROME }, profiles: { p: { engine, geo: 'JP' } } }) as unknown as AppConfig;

// Chrome ends a service worker that nobody needs and starts it with the next visit. While a client is attached the new one
// waits to be let go, and the page of its site waits for it.
const WORKER = `const own = async () => JSON.stringify({ cores: navigator.hardwareConcurrency, agent: navigator.userAgent, languages: navigator.languages,
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale, hints: await navigator.userAgentData?.getHighEntropyValues(['platformVersion', 'architecture', 'model']) });
  self.addEventListener('fetch', event => { if (new URL(event.request.url).pathname === '/own') event.respondWith(own().then(text => new Response(text))); });`;
const PAGE = "<script>navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => { document.title = 'ready'; });</script>";

test('a service worker that was stopped answers the next visit, with the same persona', { timeout: 120_000 }, async t => {
  const engine = chromeHere();
  if (!engine) { t.skip('No Chrome on this host'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-worker-'));
  const server = createServer((request, response) => {
    const script = request.url === '/worker.js';
    response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    response.end(script ? WORKER : request.url === '/' ? PAGE : '<title>other</title>');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo, site = `http://localhost:${port}`, elsewhere = `http://127.0.0.1:${port}/other`;
  const config = settings(root, engine);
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
    assert.deepEqual([first.zone, first.locale, first.languages[0]], ['Asia/Tokyo', 'ja-JP', 'ja-JP']);
    for (let round = 0; round < 3; round++) {
      await page.goto(elsewhere);
      await cdp.send('Target.closeTarget', { targetId: (await worker())!.targetId });
      while (await worker()) await page.waitForTimeout(20);
      assert.deepEqual(await visit(), first);
      // This time it goes on without a page.
      await page.goto(elsewhere);
      assert.deepEqual(await visit(), first);
    }
    // The browser was closed, and the tab shows another site: the worker starts in a process that has no page yet.
    await browser.pool.closeProfile();
    browser = await start();
    await browser.page.goto(elsewhere);
    assert.deepEqual(await browser.visit(), first);
  } finally {
    await browser.pool.closeProfile();
    server.close();
    removeDir(root);
  }
});

// Chrome keeps the time zone and locale for a whole renderer process, for the page that set them first (#416).
test('a tab that goes to another site leaves the other tabs of its site where they are', { timeout: 120_000 }, async t => {
  const engine = chromeHere();
  if (!engine) { t.skip('No Chrome on this host'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-place-'));
  const own = "() => [Intl.DateTimeFormat().resolvedOptions().timeZone, Intl.DateTimeFormat().resolvedOptions().locale, new Date(0).getHours()].join(' ')";
  const server = createServer((request, response) => {
    const script = request.url === '/worker.js';
    response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    response.end(script ? `const own = ${own}; onmessage = () => postMessage(own());` : `<script>const own = ${own}, worker = new Worker('/worker.js'); const both = () => new Promise(done => { worker.onmessage = ({ data }) => done([own(), data]); worker.postMessage(1); });</script>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo, site = `http://localhost:${port}/`;
  const pool = new ExternalEnginePool(settings(root, engine), async () => 0);
  try {
    const page = await pool.openPage('p', engine, () => undefined), here = ['Asia/Tokyo ja-JP 9', 'Asia/Tokyo ja-JP 9'];
    for (let round = 0; round < 3; round++) {
      await page.goto(site);
      await page.evaluate(() => { document.onclick = () => { window.open(location.href); }; });
      const [other] = await Promise.all([page.context().waitForEvent('page'), page.mouse.click(60, 60)]);
      await other.waitForLoadState();
      assert.deepEqual(await other.evaluate('both()'), here);
      await page.goto(`http://127.0.0.1:${port}/`);
      await other.waitForTimeout(100);
      assert.deepEqual(await other.evaluate('both()'), here);
      await other.close();
    }
  } finally {
    await pool.closeProfile();
    server.close();
    removeDir(root);
  }
});
