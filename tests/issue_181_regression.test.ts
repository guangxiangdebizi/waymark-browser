import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { replay } from '../src/browser/input/ReplayExecutor.js';
import { pageInput } from '../src/browser/input/device.js';
import { withDeviceShape } from '../src/browser/persona/deviceSettings.js';
import { bindPersonaToEngine } from '../src/browser/persona/IdentityResolver.js';
import { runLiveFingerprintProbe } from '../src/browser/persona/liveProbe.js';
import { loadOrCreatePersona, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import { buildEngineInitScript, personaCdpOverrides } from '../src/browser/persona/PersonaInjector.js';
import { phoneKeeps } from '../src/browser/persona/phonePersona.js';
import { validatePersona } from '../src/browser/persona/PersonaValidator.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { deviceSettings } from '../src/core/deviceOptions.js';
import { phoneModels } from '../src/core/phoneLayout.js';
import { profileSettings } from '../src/profiles.js';
import { removeDir } from './fixtures/removeDir.js';
import { tellOfPress } from '../src/browser/perception/evaluateResult.js';

const temp = (name: string) => mkdtempSync(join(tmpdir(), `wm-181-${name}-`));
const drop = (root: string) => { try { removeDir(root); } catch { /* a helper of the closed browser can hold a file */ } };
const VERSION = '159.0.8154.112';
const settings = (device: object) => deviceSettings(device, false, (field, message) => new Error(`${field}: ${message}`), 'p');

test('#181: every phone of the table is one device, and a contradiction names its field', () => {
  const root = temp('table');
  try {
    const drawn = loadOrCreatePersona('p', root);
    for (const model of phoneModels) for (const orientation of ['portrait', 'landscape']) for (const input of ['touch', 'mouse']) for (const engine of ['chrome', 'edge', 'chromium', 'electron'] as const) {
      const phone = bindPersonaToEngine(withDeviceShape(drawn, settings({ form: 'phone', model, orientation, input })), VERSION, engine);
      assert.deepEqual(validatePersona(phone, { engine }).errors, [], `${model} ${orientation} ${input} ${engine}`);
      const { userAgentOverride, deviceMetrics, hardwareConcurrency } = personaCdpOverrides(phone), hints = (userAgentOverride as { userAgentMetadata: Record<string, unknown> }).userAgentMetadata;
      assert.equal(userAgentOverride.userAgent, 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36');
      assert.deepEqual([hints.platform, hints.mobile, hints.model, hints.formFactors, hints.architecture, hints.bitness], ['Android', true, model, ['Mobile'], '', '']);
      assert.equal(deviceMetrics.mobile, true);
      assert.equal(deviceMetrics.screenWidth > deviceMetrics.screenHeight, orientation === 'landscape');
      assert.equal(hardwareConcurrency, 8);
    }
    const phone = withDeviceShape(drawn, settings({ form: 'phone' }));
    for (const [field, change] of Object.entries({ platform: { platform: 'Win32' }, userAgent: { userAgent: drawn.userAgent }, architecture: { architecture: 'x86' }, deviceMemory: { deviceMemory: 16 }, maxTouchPoints: { maxTouchPoints: 1 }, screen: { screen: drawn.screen } })) {
      assert.deepEqual(validatePersona({ ...phone, ...change } as DevicePersona).issues.map(item => item.field).filter(item => item === field), [field]);
    }
    assert.equal(withDeviceShape(drawn, settings({ cores: 8 })).phone, undefined, 'a computer stays one');
    assert.doesNotMatch(buildEngineInitScript(drawn, 'page'), /"platform"/, 'a computer of this system has the platform from Chrome');
    for (const target of ['page', 'iframe', 'worker'] as const) assert.match(buildEngineInitScript(phone, target), /armv81/);
  } finally { drop(root); }
});

test('#181: a signed-in profile never becomes a phone, and a phone is no Firefox', () => {
  const read = (options: object) => profileSettings({ browser: {}, profiles: { p: options } } as never);
  assert.throws(() => read({ device: { form: 'phone' }, cookies: { anonymous: false } }), /anonymous profile/);
  assert.throws(() => read({ engine: 'camoufox', cookies: { anonymous: true }, device: { form: 'phone' } }), /Chrome for Android, which camoufox cannot present/);
  assert.equal(phoneKeeps(undefined, 'Emulation.setDeviceMetricsOverride'), false);
});

const HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phone</title>
<style>body{margin:0;height:3200px}#drag,#touch,input,a{display:block;width:200px;height:70px}#drag{touch-action:none}</style>
<script>
  const tell = () => ({ ua: navigator.userAgent, platform: navigator.platform, touch: navigator.maxTouchPoints, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory,
    mobile: navigator.userAgentData && navigator.userAgentData.mobile, screen: [screen.width, screen.height, devicePixelRatio], orientation: screen.orientation.type, coarse: matchMedia('(pointer: coarse) and (hover: none)').matches,
    fine: matchMedia('(any-pointer: fine)').matches, view: [innerWidth, innerHeight], type: navigator.connection.type });
  window.first = tell(); window.events = [];
  for (const name of ['touchstart', 'touchmove', 'wheel', 'pointermove', 'pointerdown', 'click']) addEventListener(name, e => events.push([name, e.pointerType || '']), true);
</script>
<div id="touch">Touch control</div><div id="drag">Drag</div><input aria-label="Name"><a href="/popup" target="_blank" rel="opener">Open</a>
<script>document.querySelector('#touch').addEventListener('touchend', () => { window.tapped = (window.tapped || 0) + 1; });</script>`;

async function phoneRuntime(root: string) {
  const requests: Array<{ path: string; ua: string; mobile?: string; platform?: string }> = [];
  const site = createServer((req, res) => {
    requests.push({ path: req.url!, ua: String(req.headers['user-agent']), mobile: req.headers['sec-ch-ua-mobile'] as string, platform: req.headers['sec-ch-ua-platform'] as string });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(HTML);
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  const config = { ...loadConfig('server', { quiet: true }) };
  config.profiles = { 'anon-phone': { cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7' } } } as never;
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'user'), profilesRoot: join(root, 'profiles'), restoreWorkspace: false, automationViewport: { width: 1280, height: 800 }, showAgentPointer: false } as never;
  config.browser.ambientMouse = { ...config.browser.ambientMouse, enabled: false };
  config.network = { ...config.network, checkEgress: false } as never;
  config.audit = { ...config.audit, directory: join(root, 'audit') };
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const running = new Set<() => Promise<void>>();
  const start = async () => {
    const audit = new AuditLog(config.audit.directory), capabilities = await createCapabilities(config), runtime = new BrowserRuntime(config, audit, capabilities);
    const open = async () => { const { id } = await runtime.tabs('new', undefined, url, { profile: 'anon-phone' }) as { id: number }; return { id, page: await runtime.getPage(id) }; };
    const stop = async () => { running.delete(stop); await runtime.close(); await capabilities.close?.(); };
    running.add(stop);
    return { audit, runtime, open, stop };
  };
  return { config, url, requests, start, close: async () => { for (const stop of running) await stop().catch(() => undefined); site.closeAllConnections(); site.close(); } };
}
const tell = (page: Page) => page.evaluate('tell()') as Promise<Record<string, unknown>>;
const first = (page: Page) => page.evaluate('window.first') as Promise<Record<string, unknown>>;
const PIXEL = {
  ua: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/', platform: 'Linux armv81', touch: 5, cores: 8, memory: 8, mobile: true,
  screen: [412, 915, 2.625], orientation: 'portrait-primary', coarse: true, fine: false, view: [412, 839], type: 'wifi'
};
function assertPhone(seen: Record<string, unknown>, when: string): void {
  assert.deepEqual({ ...seen, ua: String(seen.ua).replace(/Chrome\/.*/, 'Chrome/') }, PIXEL, when);
}

test('#181: live, a phone stays a phone: popup, screenshot, viewport change, restart and crash', async t => {
  if (!findEngineExecutable('chrome') && !findEngineExecutable('chromium', process.env.WAYMARK_CHROME)) { t.skip('No Chrome on this host'); return; }
  const root = temp('live'), site = await phoneRuntime(root);
  try {
    let run = await site.start();
    let { id, page } = await run.open();
    assertPhone(await first(page), 'the first script of the first document');
    await tellOfPress(page);
    const [popup] = await Promise.all([page.context().waitForEvent('page'), page.evaluate("document.querySelector('a').click()")]);
    await popup.waitForLoadState();
    assertPhone(await first(popup), 'a popup before its first script');
    await popup.close();
    await run.runtime.screenshot(id);
    await run.runtime.screenshot(id, { fullPage: true } as never);
    assertPhone(await tell(page), 'after screenshots');
    await page.setViewportSize({ width: 1280, height: 800 });
    assertPhone(await tell(page), 'after something asked for a computer\'s viewport');
    await page.goto(site.url);
    assertPhone(await first(page), 'after a navigation');
    for (const item of site.requests) assert.deepEqual([/Android 10; K.* Mobile /.test(item.ua), item.mobile, item.platform], [true, '?1', '"Android"'], item.path);

    // The browser dies under it: the next tab is the same phone.
    const guest = await page.context().browser()!.newBrowserCDPSession();
    await guest.send('Browser.crash').catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 500));
    ({ id, page } = await run.open());
    assertPhone(await first(page), 'after a crash of the browser');
    await run.stop();

    run = await site.start();
    ({ id, page } = await run.open());
    assertPhone(await first(page), 'after a restart');
    const applied = run.audit.all().find(item => item.action === 'persona.applied')!.detail!.device as Record<string, unknown>;
    assert.deepEqual([applied.form, applied.model, applied.orientation, applied.input, applied.verifiedOnHardware], ['phone', 'Pixel 7', 'portrait', 'touch', false]);
    await run.stop();
    assert.ok(existsSync(root));
  } finally { await site.close(); drop(root); }
});

test('#181: live, DevTools sessions that come and go do not show the computer for a moment', async t => {
  if (!findEngineExecutable('chrome') && !findEngineExecutable('chromium', process.env.WAYMARK_CHROME)) { t.skip('No Chrome on this host'); return; }
  const root = temp('guests'), site = await phoneRuntime(root);
  try {
    const run = await site.start(), { page } = await run.open();
    // The page is told of each change of its connection, so it sees one that lasts a moment too. `downlinkMax` shows it on a computer that is on Wi-Fi itself.
    await page.evaluate(`window.seen = {}; window.heard = {}; window.looking = setInterval(() => { for (let i = 0; i < 50; i++) seen[navigator.platform] = 1; }, 0);
      window.hear = () => { heard[navigator.connection.type + ' ' + navigator.connection.downlinkMax] = 1; }; hear(); navigator.connection.addEventListener('change', hear)`);
    for (let n = 0; n < 30; n++) await (await page.context().newCDPSession(page)).detach();
    const heard = await page.evaluate('Object.keys(heard)') as string[];
    assert.deepEqual(await page.evaluate('Object.keys(seen)'), [PIXEL.platform]);
    assert.deepEqual([heard.length, heard[0].split(' ')[0]], [1, PIXEL.type], `one connection: ${heard}`);
    // One that stays and listens to the network, as the ledger does (#311).
    const listener = await page.context().newCDPSession(page);
    await listener.send('Network.enable');
    for (const path of ['', '?same-site']) { await page.goto(site.url + path); assertPhone(await first(page), `the next document ${path}`); }
    // The computer has a cable, whatever this one has, and then no network at all.
    const computer = (offline: boolean, connectionType: string) => listener.send('Network.overrideNetworkState', { offline, latency: 5, downloadThroughput: 12e6, uploadThroughput: 12e6, connectionType: connectionType as 'ethernet' });
    await computer(false, 'ethernet');
    assertPhone(await tell(page), 'on a computer with a cable');
    await page.goto(`${site.url}?cable`);
    assertPhone(await first(page), 'the first script on a computer with a cable');
    await computer(true, 'none');
    assert.equal((await tell(page)).type, 'none', 'without a network a phone has none either');
    await listener.detach();
    await run.stop();
  } finally { await site.close(); drop(root); }
});

test('#181: live, a phone is read, tapped, typed into, swiped and taken over by touch', async t => {
  if (!findEngineExecutable('chrome') && !findEngineExecutable('chromium', process.env.WAYMARK_CHROME)) { t.skip('No Chrome on this host'); return; }
  const root = temp('input'), site = await phoneRuntime(root);
  try {
    const run = await site.start(), { id, page } = await run.open(), { runtime } = run;
    const events = async () => await page.evaluate('events.splice(0)') as Array<[string, string]>;
    const snapshot = await runtime.snapshot(id);
    assert.match(snapshot.note ?? '', /Pixel 7/);
    assert.match(JSON.stringify(snapshot), /Touch control/, 'a control that only listens for touch is listed');
    await runtime.act({ page: id, kind: 'click', selector: '#touch' });
    await runtime.act({ page: id, kind: 'type', selector: 'input', value: 'Ann 中文' });
    assert.equal(await page.inputValue('input'), 'Ann 中文');
    await runtime.act({ page: id, kind: 'drag', from: { x: 20, y: 100 }, to: { x: 170, y: 100 } });
    await runtime.act({ page: id, kind: 'scroll', dy: 300 });
    await page.waitForFunction('scrollY > 0', null, { timeout: 4000 });
    assert.equal(await page.evaluate('window.tapped'), 1);
    assert.deepEqual((await events()).filter(([name, pointer]) => name === 'wheel' || pointer === 'mouse'), [], 'the agent uses no mouse');

    // A person takes over in the live view, once with a finger and once at a computer with a mouse.
    await page.evaluate('scrollTo(0, 0)');
    const at = { rx: 0.2, ry: 0.04, pressure: 0.5, pointerId: 1 };
    for (const pointerType of ['touch', 'mouse'] as const) {
      const before = await page.evaluate('window.tapped') as number;
      await runtime.manualInput(id, target => replay(target, [
        { ...at, type: 'pointermove', seq: 0, t: 0, buttons: 0, pointerType }
      ] as never, pageInput(target) === 'touch'));
      await runtime.manualInput(id, target => replay(target, [
        { ...at, type: 'pointerdown', seq: 0, t: 0, buttons: 1, pointerType }, { ...at, type: 'pointerup', seq: 1, t: 60, buttons: 0, pointerType }
      ] as never, pageInput(target) === 'touch'));
      await page.waitForFunction(`window.tapped > ${before}`, null, { timeout: 4000 });
    }
    await runtime.manualInput(id, target => replay(target, [{ type: 'wheel', seq: 0, t: 0, rx: 0.5, ry: 0.5, dx: 0, dy: 300 }] as never, pageInput(target) === 'touch'));
    await page.waitForFunction('scrollY > 0', null, { timeout: 4000 });
    assert.deepEqual((await events()).filter(([name, pointer]) => name === 'wheel' || pointer === 'mouse'), [], 'nor does the person\'s hand bring one');
    await run.stop();
  } finally { await site.close(); drop(root); }
});

test('#181: live, the doctor finds one phone in every surface and names what is still the computer\'s', async t => {
  if (!findEngineExecutable('chrome') && !findEngineExecutable('chromium', process.env.WAYMARK_CHROME)) { t.skip('No Chrome on this host'); return; }
  const root = temp('doctor'), site = await phoneRuntime(root);
  try {
    const run = await site.start(), { runtime } = run;
    const report = await runLiveFingerprintProbe({
      config: site.config, openTab: async (url, profile) => await runtime.tabs('new', undefined, url, { profile }) as { id: number }, closeTab: id => runtime.tabs('close', id),
      livePage: id => runtime.livePage(id), engineOf: page => runtime.externalEngine(page) ?? 'chromium', snapshot: id => runtime.snapshot(id), screenshot: id => runtime.screenshot(id)
    }, { profile: 'anon-phone' });
    const by = new Map(report.checks.map(item => [item.id, item]));
    assert.deepEqual(report.checks.filter(item => item.status === 'fail'), []);
    for (const id of ['phone_identity', 'phone_pointer', 'phone_orientation', 'phone_connection', 'phone_dpr', 'form_factors', 'request_parity', 'worker_parity', 'shared_worker_parity', 'service_worker_parity', 'oopif_parity', 'service_worker_registration']) {
      assert.equal(by.get(id)?.status, 'pass', JSON.stringify(by.get(id)));
    }
    assert.match(by.get('phone_graphics')!.detail, /a Pixel 7 has Mali-G710/);
    assert.equal(by.get('phone_hardware')!.status, 'not_verified', 'nothing passes as compared with a phone');
    for (const name of ['hid', 'EyeDropper', 'queryLocalFonts', 'getDisplayMedia', 'documentPictureInPicture', 'new Notification()']) assert.ok(!(by.get('phone_interfaces')!.actual as { desktopOnly: string[] }).desktopOnly.includes(name), name);
    t.diagnostic(report.checks.filter(item => item.id.startsWith('phone_') && item.status !== 'pass').map(item => `${item.status} ${item.id}: ${item.detail}`).join('\n'));
    await run.stop();
  } finally { await site.close(); drop(root); }
});

test('#181: live, a tab keeps its place when the tab it shares a process with closes', async t => {
  if (!findEngineExecutable('chrome')) { t.skip('No Chrome on this host'); return; }
  const root = temp('zone'), site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>x</title>'); }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  const pool = new ExternalEnginePool({ mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: root, headless: true }, profiles: { p: { engine: 'chrome', geo: 'BR' } } } as never, async () => 0);
  try {
    const opener = await pool.openPage('p', 'chrome', () => undefined);
    await opener.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`);
    await tellOfPress(opener);
    const [popup] = await Promise.all([opener.context().waitForEvent('page'), opener.evaluate("void open('/two')")]);
    await popup.waitForLoadState();
    const zone = () => popup.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone + " " + Intl.DateTimeFormat().resolvedOptions().locale');
    assert.equal(await zone(), 'America/Sao_Paulo pt-BR');
    await opener.close();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(await zone(), 'America/Sao_Paulo pt-BR');
  } finally { await pool.closeAll(); site.closeAllConnections(); site.close(); drop(root); }
});
