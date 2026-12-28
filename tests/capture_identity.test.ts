import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { startStealthCdpProxy } from '../src/browser/engine/StealthCdpProxy.js';
import { stopOwnedBrowser } from '../src/browser/engine/ownedProcess.js';
import { captureAuditBytes, captureShown, captureToolScreenshot } from '../src/browser/media/screenshots.js';
import { imageSize } from '../src/browser/media/imageSize.js';
import { loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { removeDir } from './fixtures/removeDir.js';

/** All a page can notice of a picture being taken: its screen and size at any moment, events, and changes to its document. */
const WATCH = `<!doctype html><body style="margin:0;height:3000px"><p id=x style="width:120px;height:60px;background:#c33">x</p><input id=i autofocus><script>
const seen = new Set(), noticed = new Set(), port = new MessageChannel(), note = () => seen.add([screen.width, screen.height, devicePixelRatio].join('x'));
port.port1.onmessage = () => { note(); port.port2.postMessage(0); };
addEventListener('load', () => setTimeout(() => {
  port.port2.postMessage(0);
  for (const type of ['resize', 'scroll', 'blur', 'focus', 'visibilitychange', 'beforeprint', 'pointermove', 'mousemove']) for (const on of [window, document]) on.addEventListener(type, () => { note(); noticed.add(type); }, true);
  visualViewport.addEventListener('resize', () => noticed.add('viewport resize'));
  matchMedia('(resolution: 1.25dppx)').addEventListener('change', () => noticed.add('dpr change'));
  new ResizeObserver(() => { if (window.first) noticed.add('layout'); window.first = 1; }).observe(document.documentElement);
  new MutationObserver(list => { for (const m of list) noticed.add('dom ' + m.type + ' ' + (m.attributeName || [...m.addedNodes].map(n => n.nodeName).join())); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  window.ready = 1;
}, 200));</script>`;

test('pictures are taken and the page keeps the screen of its persona, whoever takes them (#178)', { timeout: 90_000 }, async t => {
  const exe = findEngineExecutable('chrome') ?? findEngineExecutable('edge') ?? findEngineExecutable('chromium');
  if (!exe) { t.skip('No Chromium browser on this machine'); return; }
  const root = mkdtempSync(join(tmpdir(), 'wm-capture-'));
  const drawn = loadOrCreatePersona('capture', root, { region: 'US' });
  const persona = { ...drawn, gpu: { basis: 'host' as const, vendor: '', architecture: '' }, screen: { ...drawn.screen, width: 2048, height: 1152, availWidth: 2048, availHeight: 1152, dpr: 1.25 } } as typeof drawn;
  const site = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(WATCH); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const port = 30300 + Math.floor(Math.random() * 300);
  const proc = spawn(exe, [`--user-data-dir=${join(root, 'prof')}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--headless=new', '--no-first-run', '--no-sandbox', 'about:blank'], { stdio: 'ignore', detached: process.platform !== 'win32' });
  try {
    for (let i = 0; i < 100; i++) { if (await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.ok, () => false)) break; await new Promise(r => setTimeout(r, 100)); }
    const proxy = await startStealthCdpProxy(`http://127.0.0.1:${port}`, { persona });
    try {
      const context = (await chromium.connectOverCDP(proxy.endpoint, { isLocal: true })).contexts()[0];
      const external = { isExternal: true, targetIdOf: async () => undefined }, own = { ...external, isExternal: false };
      const guest = async (page: Page, method?: string, params: object = {}) => {
        const cdp = await context.newCDPSession(page);
        try { return method ? await cdp.send(method as 'Page.captureScreenshot', params) : undefined; } finally { await cdp.detach(); }
      };
      const clip = { x: 0, y: 0, width: 300, height: 200, scale: 1 };
      const ways: Record<string, (page: Page) => Promise<Buffer | undefined | void>> = {
        'evidence, own engine': page => captureAuditBytes(page, 60, external),
        'evidence, Playwright': page => captureAuditBytes(page, 60, own),
        'tool': async page => (await captureToolScreenshot(page, { fullPage: false, type: 'png', offscreen: false }, external)).bytes,
        'tool, full page': async page => (await captureToolScreenshot(page, { fullPage: true, type: 'png', offscreen: false }, external)).bytes,
        'tool, narrowed': async page => (await captureToolScreenshot(page, { fullPage: false, type: 'jpeg', maxWidth: 300, offscreen: false }, external)).bytes,
        'solver, area': page => captureShown(page, { x: 0, y: 0, width: 100, height: 80 }),
        'solver, element': page => captureShown(page.locator('#x')),
        'another session, area': async page => Buffer.from((await guest(page, 'Page.captureScreenshot', { format: 'png', clip }))!.data, 'base64'),
        'another session comes and goes': async page => { await guest(page); await guest(page, 'Page.enable'); await guest(page, 'Runtime.enable'); }
      };
      /** What a page noticed from its load until a moment after `act`: the same steps and waits for every page. */
      const noticedDuring = async (act: (page: Page) => Promise<void>) => {
        const page = await context.newPage();
        await page.goto(url);
        await page.waitForFunction('window.ready');
        await page.waitForTimeout(100);
        await act(page);
        await page.waitForTimeout(150);
        const found = await page.evaluate('[...seen, ...noticed].join(", ")') as string;
        await page.close();
        return found;
      };
      // The first page of a fresh browser can get its focus and window size late (Chrome 159), whatever is done with it.
      // So the comparison is with a page on which nothing was done, and it starts once such a page has nothing to tell:
      // everything a page notices after that comes from the picture.
      const untouched: string[] = [];
      do untouched.push(await noticedDuring(() => new Promise(done => setTimeout(done, 300)))); while (untouched.at(-1) !== '2048x1152x1.25' && untouched.length < 5);
      if (untouched.length > 1) t.diagnostic(`pages on which nothing was done noticed: ${untouched.join(' | ')}`);
      assert.equal(untouched.at(-1), '2048x1152x1.25', `a page on which nothing is done comes to rest: ${untouched.join(' | ')}`);
      const wrong: string[] = [];
      for (const [name, take] of Object.entries(ways)) {
        const found = await noticedDuring(async page => {
          for (let round = 0; round < 2; round++) {
            const bytes = await take(page);
            if (bytes !== undefined || !name.startsWith('another session comes')) assert.ok(bytes && imageSize(bytes)!.width > 50, `${name}: there is a picture`);
          }
        });
        // The whole of a long page cannot be painted without laying it out anew; its screen stays all the same.
        const allowed = name === 'tool, full page' ? `${untouched.at(-1)}, resize, viewport resize, layout` : untouched.at(-1);
        if (found !== allowed) wrong.push(`${name}: ${found}`);
      }
      assert.deepEqual(wrong, []);
    } finally { await proxy.close(); }
  } finally {
    await stopOwnedBrowser(proc, true).catch(() => undefined);
    site.close();
    try { removeDir(root); } catch { /* a crash handler can hold a file */ }
  }
});
