import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { netRuntime } from './fixtures/netRuntime.js';
import { refOf } from './fixtures/perception.js';

// #425: a person minimises the browser window, and an agent goes on opening tabs in it. Only Windows has a window manager
// everywhere this runs; the windows open on the desktop, so this is not part of the unit suite.
const engines = (['chrome', 'edge'] as const).filter(engine => process.platform === 'win32' && findEngineExecutable(engine));
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));

for (const engine of engines) for (const persona of [false, true]) test(`${engine}${persona ? ', a device of its own' : ''}: new tabs work and leave the window away`, { timeout: 100_000 }, async t => {
  const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<!doctype html><title>${req.url}</title><button style="position:absolute;left:300px;top:200px" onclick="this.innerText='OK'">Count</button>`); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { runtime, open } = await netRuntime(t, config => {
    config.browser.headless = false;
    (config.browser as { engine?: string }).engine = engine;
    config.safety = { ...config.safety, mode: 'off' };
    if (persona) config.browser.persona = 'on';
  });
  const pageOf = (id: number): Page => (runtime as unknown as { s: { page(id: number): Page } }).s.page(id), base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const first = await open(`${base}first`), cdp = await pageOf(first).context().newCDPSession(pageOf(first)), { windowId } = await cdp.send('Browser.getWindowForTarget');
  const state = async () => (await cdp.send('Browser.getWindowBounds', { windowId })).bounds.windowState;
  const put = async (windowState: 'minimized' | 'normal') => { await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState } }); await wait(400); };
  const view = async (id: number) => await pageOf(id).evaluate('[innerWidth, innerHeight, devicePixelRatio, screen.width, screen.height].join()') as string;
  const click = async (id: number) => {
    await runtime.act({ page: id, kind: 'click', ref: refOf((await runtime.snapshot(id)).text, /Count/) } as never);
    assert.equal(await pageOf(id).evaluate('document.querySelector("button").innerText'), 'OK');
  };
  const usual = await view(first);
  assert.match(usual, /^[1-9]\d+,[1-9]\d+,/);

  await put('minimized');
  const tabs: number[] = [];
  for (let i = 0; i < 4; i++) {
    tabs.push(await open(`${base}${i}`));
    assert.equal(await state(), 'minimized', `tab ${i} left the window where the person put it`);
    assert.equal(await view(tabs[i]), usual, `tab ${i} has the size and the screen of the others`);
    await click(tabs[i]);
  }
  // Several at once, as two agents do it.
  const together = await Promise.all(['a', 'b', 'c'].map(name => open(base + name)));
  assert.equal(await state(), 'minimized');
  for (const id of together) assert.equal(await view(id), usual);

  // The person takes the window back and makes it narrower (wider may not fit the screen of a service session): the tab in front follows it, and so does one that is brought to the front.
  await put('normal');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: 700, height: 500 } });
  const narrow = async (id: number) => { for (let i = 0; i < 40; i++) { const now = Number((await view(id)).split(',')[0]); if (now < 700) return now; await wait(150); } return Number((await view(id)).split(',')[0]); };
  await runtime.tabs('active', tabs[0]);
  assert.ok(await narrow(tabs[0]) < 700, `a tab brought to the front has the size of its window: ${await view(tabs[0])}`);
  assert.equal((await view(tabs[0])).split(',').slice(2).join(), usual.split(',').slice(2).join(), 'the screen is still the one of the profile');
  await click(await open(`${base}last`));
  assert.equal(await state(), 'normal', 'a window that is there stays there');
});
if (!engines.length) console.log('SKIP #425: no Chrome or Edge on Windows');
