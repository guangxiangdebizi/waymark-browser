import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { BrowserContext, Page } from 'playwright-core';
import { launchStealthChromium } from '../src/browser/engine/stealthChromium.js';
import type { AppConfig } from '../src/types.js';
import { noChromium } from './fixtures/handover/rig.js';
import { removeDir } from './fixtures/removeDir.js';
import { eventually } from './fixtures/waymarkServer.js';

/** Two moments of going from page to page: a page that comes back out of the browser's cache, and one that is about to go. */
const SEEN = `() => { const d = new Date(1766500000000), z = Intl.DateTimeFormat().resolvedOptions(); return [z.timeZone, z.locale, navigator.hardwareConcurrency, String(d), d.getHours(), d.getDay(), d.getTimezoneOffset(), d.toLocaleString(), String(new Date(NaN)), screen.width, screen.height, screen.availWidth, screen.availHeight].join('|'); }`;
/** The functions that stand in for a moment when a page leaves, by what they say they are. */
const OWN = `() => [Date.prototype.toString, Date.prototype.getHours, Intl.DateTimeFormat, Object.getOwnPropertyDescriptor(Navigator.prototype, 'hardwareConcurrency').get].map(String).join()`;
const CHROMES = 'function toString() { [native code] },function getHours() { [native code] },function DateTimeFormat() { [native code] },function get hardwareConcurrency() { [native code] }';
const root = mkdtempSync(join(tmpdir(), 'wm-restore-')), reports: Array<{ event: string; seen: string }> = [];
let context: BrowserContext, page: Page, server: http.Server, port: number;

before(async () => {
  if (noChromium) return;
  server = http.createServer((req, res) => {
    if (req.url === '/report') { let body = ''; req.on('data', chunk => { body += chunk; }).on('end', () => { reports.push(JSON.parse(body)); res.end(); }); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    // The page hears the empty one leave that its new tab begins with.
    const opens = (name: string, address: string) => `<button onclick="const tab = window.open('${address}'); window.heard = []; tab.addEventListener('pagehide', () => heard.push(tab.eval(see.textContent)))">${name}</button>`;
    const frames = req.url === '/shop' ? `<input id=q><script id=see type=text>(${SEEN})()</script>${opens('Open', '/opened')}${opens('Far', `http://localhost:${port}/opened`)}<button onclick="window.open('/last')">Last</button><iframe src="/near"></iframe><iframe src="http://localhost:${port}/far"></iframe>` : '';
    if (req.url === '/opened') { res.end(`<!doctype html><title>opened</title><script>window.first = (${OWN})()</script>`); return; }
    const last = req.url === '/last' ? `<script>for (const event of ['pagehide', 'visibilitychange', 'unload']) (event === 'visibilitychange' ? document : window).addEventListener(event, () => navigator.sendBeacon('/report', JSON.stringify({ event, seen: (${SEEN})() })));</script>` : '';
    res.end(`<!doctype html><title>${req.url}</title><p>${req.url}</p>${frames}${last}`);
  });
  await new Promise<void>(resolve => server.listen(0, '0.0.0.0', resolve));
  ({ port } = server.address() as AddressInfo);
  const config = { settingsFile: join(root, 'settings.json'), browser: { userDataDir: root, executablePath: 'auto', headless: true, persona: 'on', geo: 'JP' }, network: { checkEgress: false } } as unknown as AppConfig;
  ({ context } = await launchStealthChromium({ config, profile: 'default', engine: 'chromium', userDir: join(root, 'engine-chromium'), managedProxyPort: async () => 0 }));
  page = context.pages()[0] ?? await context.newPage();
});
after(async () => { await context?.close(); server?.closeAllConnections(); server?.close(); removeDir(root); });

test('back and forward answer when the page is there, with every frame of it, also from another process', { skip: noChromium, timeout: 60_000 }, async () => {
  await page.goto(`http://127.0.0.1:${port}/shop`);
  await page.fill('#q', 'half a question');
  for (let round = 0; round < 3; round++) {
    await page.goto(`http://localhost:${port}/other`);
    // The wait is for `load`: DevTools never tells of one here, and this ran into its limit.
    await page.goBack({ waitUntil: 'load', timeout: 5000 });
    assert.equal(await page.inputValue('#q'), 'half a question', 'the page as it was left: it came out of the cache');
    assert.deepEqual(page.frames().map(frame => new URL(frame.url()).pathname).sort(), ['/far', '/near', '/shop']);
    for (const frame of page.frames()) assert.equal(await frame.evaluate(() => document.title), new URL(frame.url()).pathname);
    const seen = await Promise.all(page.frames().map(frame => frame.evaluate(`(${SEEN})()`)));
    assert.equal(new Set(seen).size, 1, `one device in every frame: ${seen.join(' <> ')}`);
    assert.match(String(seen[0]), /^Asia\/Tokyo\|ja\|/);
    await page.goForward({ waitUntil: 'load', timeout: 5000 });
    assert.equal(await page.title(), '/other');
    assert.equal(page.frames().length, 1);
    await page.goBack({ waitUntil: 'load', timeout: 5000 });
  }
});

test('#144 the last report of a page that goes to another site tells of the same device as the page did', { skip: noChromium, timeout: 60_000 }, async () => {
  await page.goto(`http://127.0.0.1:${port}/last`);
  const before = String(await page.evaluate(`(${SEEN})()`));
  assert.match(before, /^Asia\/Tokyo\|ja\|/);
  await page.goto(`http://localhost:${port}/other`);
  await eventually(() => reports.length >= 2, 'the last reports');
  for (const { event, seen } of reports) assert.equal(seen, before, event);
  await page.goBack({ waitUntil: 'load', timeout: 5000 });
  assert.equal(await page.evaluate(`(${SEEN})()`), before);
  assert.equal(await page.evaluate(`(${OWN})()`), CHROMES, 'and every function is Chrome\'s own again');
});

test('#512 a tab that a page opens has Chrome\'s own functions from its first script', { skip: noChromium, timeout: 60_000 }, async () => {
  await page.goto(`http://127.0.0.1:${port}/shop`);
  // It begins as an empty page, and one of the same site takes over the window of that one with all that was changed as it left.
  const account = await page.evaluate(`(${SEEN})()`);
  for (const [name, round] of ['Open', 'Far'].flatMap(name => [1, 2, 3].map(round => [name, round] as const))) {
    const [opened] = await Promise.all([context.waitForEvent('page'), page.click(`text=${name}`)]);
    await opened.waitForLoadState();
    assert.equal(await opened.evaluate('window.first'), CHROMES, `${name} ${round}`);
    assert.deepEqual(await page.evaluate('heard'), [account], `${name} ${round}: the empty page is the account's to its end as well`);
    await opened.close();
  }
});

test('#512 the last report of a tab that closes tells of the same device as the page did', { skip: noChromium, timeout: 60_000 }, async () => {
  await page.goto(`http://127.0.0.1:${port}/shop`);
  for (const how of ['by itself', 'by Waymark']) {
    const [opened] = await Promise.all([context.waitForEvent('page'), page.click('text=Last')]);
    await opened.waitForLoadState();
    const before = String(await opened.evaluate(`(${SEEN})()`));
    reports.length = 0;
    await (how === 'by itself' ? opened.evaluate('window.close()').catch(() => undefined) : opened.close({ runBeforeUnload: true }));
    await eventually(() => reports.length >= 2, `the last reports of a tab closed ${how}`);
    for (const { event, seen } of reports) assert.equal(seen, before, `${event} of a tab closed ${how}`);
  }
});
