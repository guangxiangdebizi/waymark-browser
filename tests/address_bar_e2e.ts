import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { CLOSES_WITHIN_MS } from '../src/app/exitGuard.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { EXIT_MS } from '../src/browser/engine/ownedProcess.js';
import { askToClose, endAll, freePort, gone, newData, ready, start } from './fixtures/desktopStart.js';
import { servePages, until, type LedgerEvent } from './fixtures/electronApp.js';

// #426: an error before a page exists and an error in a page need different retry targets.
const at = process.argv.indexOf('--shots'), shots = at > 0 ? process.argv[at + 1] : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const site = await servePages({ '/first': '<title>First address</title>', '/next': '<title>Next address</title>' });
interface Tab { id: number; url: string; active: boolean; isHome: boolean; title: string }

async function exercise(engine: 'chrome' | 'edge', executablePath: string) {
  const data = await newData(), config = JSON.parse(readFileSync(data.config, 'utf8'));
  Object.assign(config.browser, { engine, persona: 'off' });
  writeFileSync(config.settingsFile, JSON.stringify({ network: config.network }));
  delete config.network;
  writeFileSync(data.config, JSON.stringify(config));
  const app = start(data, { attended: false, env: { WAYMARK_HOME: join(data.directory, 'home') } });
  let client: Browser | undefined;
  const noRejection = () => assert.equal(app.log().split('\n').find(line => /UnhandledPromiseRejection|Unhandled promise rejection/.test(line)), undefined);
  try {
    await ready(data, app.child);
    const [port] = readFileSync(join(config.browser.userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
    client = await chromium.connectOverCDP('http://127.0.0.1:' + port);
    const shell = await until('the desktop shell', () => client!.contexts().flatMap(c => c.pages()).find(p => p.url().includes('agent-shell=1')));
    const errors: string[] = [];
    shell.on('pageerror', error => errors.push(error.message));
    const list = (): Promise<Tab[]> => shell.evaluate(() => (window as any).agentShell.list());
    const address = shell.locator('#address'), retry = shell.locator('#address-retry');
    const viewport = () => shell.evaluate(() => ({ width: innerWidth, fine: matchMedia('(pointer:fine) and (hover:hover)').matches,
      touch: matchMedia('(pointer:coarse) and (hover:none)').matches, overflow: document.querySelector('#toolbar')!.scrollWidth - innerWidth }));
    const submit = async (url: string) => { await address.fill(url); await address.press('Enter'); };
    const shot = async (name: string) => {
      if (shots) await shell.screenshot({ path: join(shots, engine + '-' + name + '.png'), clip: { x: 0, y: 0, width: await shell.evaluate(() => innerWidth), height: 100 } });
    };
    const failed = (url: string) => until('retry with the attempted address', async () => {
      noRejection();
      // The ledger records a failed visit before the next shell paint. Read one coherent frame.
      const frame = await shell.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>('#address')!, button = document.querySelector('#address-retry');
        return { value: input.value, right: input.getBoundingClientRect().right, box: button?.getBoundingClientRect().toJSON(), label: button?.getAttribute('aria-label') };
      });
      if (frame.value !== url || !frame.box?.width) return false;
      assert.ok(frame.right > 0 && frame.right <= frame.box.x + 1 && frame.label, 'the retry is labelled and does not overlap the address');
      return frame.box;
    });
    const loaded = (url: string, title: string) => until('the requested page in front', async () => {
      noRejection();
      const current = (await list()).find(t => t.active);
      return current?.url === url && current.title === title && !await retry.isVisible() && await address.inputValue() === url && current;
    });

    const home = await until('Home', async () => (await list()).find(t => t.active && t.isHome));
    const first = site.url + '/first';
    // The second process exits before CDP is available. No regular browser profile is opened.
    const holder = await chromium.launchPersistentContext(join(config.browser.userDataDir, 'engine-' + engine), { executablePath, headless: false });
    try {
      await submit(first);
      await failed(first);
      if (shots) console.log(engine, 'desktop', await viewport());
      assert.deepEqual((await list()).map(t => [t.id, t.active, t.isHome]), [[home.id, true, true]]);
      assert.ok(holder.pages().length, 'the original browser was left running');
      await shot('launch-failure');
    } finally { await holder.close(); }
    await retry.click();
    const retained = await loaded(first, 'First address');
    assert.equal((await list()).length, 1);

    // Repeat a refused first navigation from a new Home. Its error belongs to this tab only.
    await shell.locator('#new-tab').click();
    await until('a second Home', async () => (await list()).some(t => t.active && t.isHome));
    const refused = 'http://127.0.0.1:' + await freePort() + '/refused';
    await submit(refused);
    await failed(refused);
    const errorTab = (await list()).find(t => t.active);
    assert.ok(errorTab && !errorTab.isHome && errorTab.id !== retained.id, 'only the failed tab is active');
    const failures = async () => {
      const result = await (await fetch('http://127.0.0.1:' + data.port + '/api/audit/events?limit=100')).json();
      return (result.events ?? result).filter((e: LedgerEvent) => e.action === 'navigate' && e.status === 'failure').length;
    };
    const before = await failures();
    await submit(refused);
    await until('the second refused visit', async () => await failures() > before);
    await failed(refused);
    assert.deepEqual((await list()).map(t => [t.id, t.active]), [[retained.id, false], [errorTab.id, true]]);
    await shot('refused');
    // Exercise an actual touch input on the same shell, not a synthetic DOM click.
    const cdp = await shell.context().newCDPSession(shell);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await until('a touch-sized toolbar', async () => { const view = await viewport(); return view.width === 390 && view.touch; });
      await shot('touch');
      const box = await failed(refused);
      if (shots) console.log(engine, 'touch', await viewport(), box);
      assert.ok((await viewport()).overflow <= 0, 'the toolbar fits a touch viewport');
      assert.ok(box.x + box.width <= 390, 'the whole retry is on screen');
      const count = await failures();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await until('the touch retry', async () => await failures() > count);
      await failed(refused);
    } finally {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.detach();
    }
    const next = site.url + '/next';
    await submit(next);
    assert.equal((await loaded(next, 'Next address')).id, errorTab.id);
    assert.deepEqual((await list()).map(t => t.url), [first, next]);
    await shot('recovered');
    assert.deepEqual(errors, []);
  } finally {
    await client?.close();
    // Include shutdown of the external browser, unlike the native-only desktop start fixture.
    assert.equal(await askToClose(data), 200);
    assert.equal(await gone(app.child, CLOSES_WITHIN_MS + EXIT_MS), 0);
  }
  noRejection();
  console.log('PASS ' + engine + ': launch failure, retry, repeated refusal and recovery without duplicate tabs');
}

try {
  const engines = (['chrome', 'edge'] as const).filter(name => findEngineExecutable(name));
  assert.ok(engines.length, 'the address bar test needs a local Edge or Chrome');
  for (const engine of engines) await exercise(engine, findEngineExecutable(engine)!);
} finally {
  site.server.closeAllConnections();
  site.server.close();
  await endAll();
}
