import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Actor } from '../src/audit/Actor.js';
import { runAs } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { parseDeviceText } from '../src/core/deviceOptions.js';
import { findGpus } from '../src/core/gpuFamilies.js';
import { hostGpuOf } from '../src/browser/engine/cdpEcho.js';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { launchStealthChromium } from '../src/browser/engine/stealthChromium.js';
import { changeDevice, dueReason, exitMoved, notePresented, routeOf } from '../src/browser/persona/deviceRotation.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { rotateProfilePersona } from '../src/browser/persona/runtimePersona.js';
import { loadOrCreatePersona, personaFile, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import { openExits } from '../src/browser/network/exits.js';
import { deviceSettingsOf, profileSettings, replaceProfiles, type ProfileOptions } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = (name: string) => mkdtempSync(join(tmpdir(), `wm-device-${name}-`));
const clean = (root: string) => { identityLedger.clear(); try { removeDir(root); } catch { /* a crash handler can hold a file */ } };
const configAt = (root: string, profiles: Record<string, ProfileOptions>, network: object = { checkEgress: false }) => ({ mode: 'desktop', settingsFile: join(root, 'settings.json'), network, browser: { userDataDir: root, headless: true, executablePath: 'auto' }, profiles }) as unknown as AppConfig;
const HOST = { country: 'US', region: 'US', timezone: 'America/New_York', locale: 'en-US', languages: ['en-US', 'en'], acceptLanguage: 'en-US,en;q=0.9', source: 'host' as const };
const RTX = hostGpuOf({ glVendor: 'Google Inc. (NVIDIA)', glRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 5060 (0x00002D05) Direct3D11 vs_5_0 ps_5_0, D3D11)' })!;
const agent: Actor = { agent: 'codex', source: 'declared', transport: 'mcp-http' };
const anon = { cookies: { anonymous: true } };
const onDisk = (root: string, name: string) => JSON.parse(readFileSync(personaFile(join(root, 'profiles', name)), 'utf8')) as DevicePersona;
const presented = async (config: AppConfig, profile: string, engine: 'chrome' | 'edge' = 'chrome') => {
  const { identity } = await launchIdentity({ config, profile, engine, engineChrome: '159.0.8154.112', host: HOST, hostPlatform: 'win32', readGpu: async () => RTX });
  assert(identity.mode === 'persona');
  return identity.persona;
};

test('device: cards are found by name, id and architecture; mistakes name the setting', () => {
  assert.deepEqual(findGpus('rtx 5070').map(item => item.device.name), ['NVIDIA GeForce RTX 5070'], 'not the Ti and not the laptop card');
  assert.deepEqual(findGpus('0x2F04').map(item => item.device.name), ['NVIDIA GeForce RTX 5070']);
  assert.equal(findGpus('UHD Graphics 630').length, 6, 'one name, six chips');
  assert.equal(findGpus('Radeon RX 6600')[0].family.architecture, 'rdna-2');
  assert.ok(findGpus('blackwell').length > 5 && findGpus('blackwell').every(item => item.family.architecture === 'blackwell'));
  const check = (device: unknown, more: ProfileOptions = anon) => () => profileSettings({ profiles: { p: { ...more, device } as ProfileOptions } });
  for (const [device, message] of [
    [{ gpu: 'RTX 9999' }, /profiles\.p\.device\.gpu: "RTX 9999" is not a card/], [{ screen: '1920' }, /device\.screen: expected/], [{ cores: 1 }, /device\.cores: expected/],
    [{ memory: 12 }, /device\.memory: expected/], [{ change: 'daily' }, /device\.change: expected/], [{ gpus: 'x' }, /device\.gpus: is not a device setting/], ['x', /profiles\.p\.device: expected an object/]
  ] as const) assert.throws(check(device), message);
  for (const change of ['start', 'exit', '6h']) assert.throws(check({ change }, {}), /device\.change: is only allowed for anonymous profiles/, 'a signed-in account keeps its device');
  assert.doesNotThrow(check({ gpu: 'RTX 5070', cores: 16 }, {}), 'choosing one by hand is up to the owner');
});

test('device: the command line form', () => {
  assert.deepEqual(parseDeviceText('gpu=RTX 5070, RTX 5080; screen=1536x864@1.25; cores=8,16; change=6h; seed=7; unchecked=true'),
    { gpu: ['RTX 5070', 'RTX 5080'], screen: '1536x864@1.25', cores: [8, 16], change: '6h', seed: '7', unchecked: true });
  assert.deepEqual(parseDeviceText('{"cores": 16}'), { cores: 16 });
  assert.equal(parseDeviceText('nonsense'), undefined);
});

test('device: what is set is presented and never written over the drawn device; what is not set stays as drawn', async () => {
  const root = temp('set');
  try {
    const plain = await presented(configAt(root, { p: {} }), 'p');
    const config = configAt(root, { p: { device: { gpu: ['RTX 5070', 'RTX 4070'], screen: '1536x864@1.25', cores: 6, memory: 8 } } });
    const set = await presented(config, 'p');
    assert.match(set.webgl.unmaskedRenderer, /RTX 5070 \(0x00002F04\)/, 'of two cards the one that agrees with this machine');
    assert.deepEqual([set.gpu, set.screen.width, set.screen.height, set.screen.dpr, set.hardwareConcurrency, set.deviceMemory, set.memoryIsSet], [{ basis: 'set', vendor: 'nvidia', architecture: 'blackwell' }, 1536, 864, 1.25, 6, 8, true]);
    const stored = onDisk(root, 'p');
    assert.deepEqual([stored.webgl, stored.screen, stored.hardwareConcurrency], [plain.webgl, plain.screen, plain.hardwareConcurrency]);
    assert.deepEqual((await presented(configAt(root, { p: {} }), 'p')).webgl, plain.webgl, 'without the setting the old device is back');

    await assert.rejects(presented(configAt(root, { p: { device: { gpu: 'RTX 4070' } } }), 'p'), /none of the cards in device\.gpu has this machine's architecture \(nvidia\/blackwell\).*Cards that agree: .*RTX 5070/);
    const odd = await presented(configAt(root, { p: { device: { gpu: 'RTX 4070', unchecked: true } } }), 'p');
    assert.match(odd.webgl.unmaskedRenderer, /RTX 4070/, 'an experiment may ask for the contradiction');
    assert.equal((await presented(configAt(root, { p: { device: { gpu: 'host' } } }), 'p')).webgl.unmaskedRenderer, RTX.renderer);
  } finally { clean(root); }
});

test('#310 device: the system chosen for a profile stays, whichever device or identity comes next', async () => {
  const root = temp('system');
  try {
    const other = process.platform === 'darwin' ? 'windows' : 'macos', shown = other === 'macos' ? 'macOS' : 'Windows';
    const config = configAt(root, { p: { ...anon, geo: 'US', personaOs: other, allowCrossOs: true, device: { change: 'start' } } });
    const systems: string[] = [], show = async () => { systems.push((await presented(config, 'p')).os); };
    await show();
    await changeDevice(config, 'p', join(root, 'profiles', 'p', 'engine-chrome'));
    await show();
    rotateProfilePersona(config, new AuditLog(join(root, 'audit')), 'p');
    await show();
    assert.deepEqual(systems, [shown, shown, shown]);
  } finally { clean(root); }
});

test('device: a seed gives the same devices in the same order on another installation', async () => {
  const roots = [temp('seed-a'), temp('seed-b')];
  try {
    const series = await Promise.all(roots.map(async (root, i) => {
      // Other profiles beside it must not matter.
      if (i) for (const name of ['x', 'y', 'z']) loadOrCreatePersona(name, join(root, 'profiles', name), { hostPlatform: 'win32' });
      // The system is named: what a profile shows is not to depend on the computer the test runs on.
      const config = configAt(root, { p: { ...anon, geo: 'US', personaOs: 'windows', allowCrossOs: true, device: { seed: 'arm-d', change: 'start', cores: [8, 12, 16, 20] } } });
      const out: unknown[] = [];
      for (let n = 0; n < 5; n++) {
        const { webgl, screen, hardwareConcurrency, generation, geo } = await presented(config, 'p');
        out.push([generation, webgl.unmaskedRenderer, screen.width, screen.dpr, hardwareConcurrency, geo.coords]);
        notePresented(config, 'p', 'direct', undefined);
        assert.equal(dueReason(config, 'p', 'direct'), 'start');
        await changeDevice(config, 'p', join(root, 'profiles', 'p', 'engine-chrome'));
      }
      return out;
    }));
    assert.deepEqual(series[0], series[1]);
    const looks = series[0].map(item => JSON.stringify((item as unknown[]).slice(1, 5)));
    assert.ok(looks.every((look, n) => look !== looks[n - 1]), 'and none looks like the one before it');
  } finally { roots.forEach(clean); }
});

test('site data cleanup covers both Chromium storage layouts and respects keepSiteData', async () => {
  const root = temp('storage'), engine = join(root, 'profiles', 'p', 'engine-chrome'), dir = join(engine, 'Default');
  const config = (keepSiteData: boolean) => configAt(root, { p: { ...anon, device: { keepSiteData } } });
  try {
    await presented(config(true), 'p');
    const names = ['LocalStorage', 'SessionStorage', 'LocalStorage-wal', 'SessionStorage-journal', 'LocalStorage-shm'];
    const folders = ['Local Storage', 'Session Storage'];
    for (const name of folders) mkdirSync(join(dir, name), { recursive: true });
    for (const name of [...names, 'LocalStorage-backup']) writeFileSync(join(dir, name), 'fixture');
    const present = () => [...names, ...folders].filter(name => existsSync(join(dir, name)));
    await changeDevice(config(true), 'p', engine);
    assert.deepEqual(present(), [...names, ...folders]);
    await changeDevice(config(false), 'p', engine);
    assert.deepEqual(present(), []);
    assert.equal(readFileSync(join(dir, 'LocalStorage-backup'), 'utf8'), 'fixture');
  } finally { clean(root); }
});

test('device: it changes with the exit or the clock, starts empty, and stays otherwise', async () => {
  const root = temp('due');
  try {
    const at = (proxy: string, device: object) => configAt(root, { p: { ...anon, proxy, device } });
    const one = at('http://user-session-1:secret@127.0.0.1:7001', { change: 'exit' }), two = at('http://user-session-2:secret@127.0.0.1:7001', { change: 'exit' });
    openExits(one);
    const [r1, r2] = [routeOf(one, 'p'), routeOf(two, 'p')];
    assert.notEqual(r1, r2, 'the session in the user name is the exit');
    assert.doesNotMatch(`${r1}${r2}`, /secret|user-session/);
    const first = await presented(one, 'p');
    assert.equal(dueReason(one, 'p', r2), undefined, 'nobody has seen this device yet');
    notePresented(one, 'p', r1, { domestic: null, international: { ip: '198.51.100.1' }, mismatch: null } as never);
    assert.equal(dueReason(one, 'p', r1), undefined);
    assert.equal(dueReason(two, 'p', r2), 'exit');
    const seen = { ...first, ...onDisk(root, 'p') }, egress = (ip: string) => ({ domestic: null, international: { ip }, mismatch: null }) as never;
    assert.deepEqual([exitMoved(one, seen, egress('198.51.100.1')), exitMoved(one, seen, egress('198.51.100.2')), exitMoved(one, seen, undefined)], [false, true, false], 'a rotating gateway: the same route, another address');

    const engineDir = join(root, 'profiles', 'p', 'engine-chrome');
    mkdirSync(join(engineDir, 'Default', 'Network'), { recursive: true });
    writeFileSync(join(engineDir, 'Default', 'Network', 'Cookies'), 'x');
    writeFileSync(join(engineDir, 'Default', 'Preferences'), '{}');
    await changeDevice(two, 'p', engineDir);
    const next = onDisk(root, 'p');
    assert.deepEqual([next.generation, next.presentedAt, next.exit], [2, undefined, undefined]);
    assert.deepEqual([existsSync(join(engineDir, 'Default', 'Network')), existsSync(join(engineDir, 'Default', 'Preferences'))], [false, true]);

    const hourly = at('direct', { change: '1h' });
    notePresented(hourly, 'p', 'direct', undefined);
    assert.equal(dueReason(hourly, 'p', 'direct'), undefined);
    writeFileSync(personaFile(join(root, 'profiles', 'p')), JSON.stringify({ ...onDisk(root, 'p'), createdAt: new Date(Date.now() - 3_700_000).toISOString() }));
    assert.equal(dueReason(hourly, 'p', 'direct'), 'interval');
    assert.equal(dueReason(configAt(root, { p: {} }), 'p', 'direct'), undefined, 'without the setting never');
    assert.equal(deviceSettingsOf(configAt(root, { p: {} }), 'p'), undefined);
  } finally { clean(root); }
});

const LOOK = `(async () => {
  // A computer with many browsers at once refuses a context for a moment while its GPU process starts over, or takes it back.
  let gpu = null;
  for (let n = 0; !gpu && n < 15; n++) {
    const gl = document.createElement('canvas').getContext('webgl'), info = gl && gl.getExtension('WEBGL_debug_renderer_info');
    gpu = info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    if (!gpu) await new Promise(done => setTimeout(done, 200));
  }
  const worker = await new Promise(done => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage([navigator.hardwareConcurrency, navigator.deviceMemory])']))); w.onmessage = e => done(e.data); });
  return { gpu, screen: [screen.width, screen.height, devicePixelRatio], cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory, worker, cookie: document.cookie, local: localStorage.getItem('mark') };
})()`;
type Seen = { gpu: string | null; screen: number[]; cores: number; memory: number; worker: number[]; cookie: string; local: string | null };

test('device: live, a set device reaches page and worker, a new exit brings a new device without the old cookies, and the ledger names both', async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('edge') ? 'edge' as const : undefined;
  if (!engine) { t.skip('No Chrome or Edge on this host'); return; }
  const root = temp('live'), site = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<p>device</p>'); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const options = (port: number, more: object = {}): Record<string, ProfileOptions> => ({ p: { ...anon, engine, geo: 'US', proxy: `http://127.0.0.1:${port}`, device: { screen: ['1920x1080', '2560x1440'], cores: [6, 10, 14], memory: 8, change: 'exit', ...more } } });
  const config = configAt(root, options(7101)), dropped: string[] = [];
  const visit = async (mark: boolean) => {
    const pool = new ExternalEnginePool(config, async () => 0, undefined, { newDevice: profile => dropped.push(profile) });
    try {
      const page = await pool.openPage('p', engine, () => undefined);
      await page.goto(url);
      const seen = await page.evaluate(LOOK) as Seen;
      if (mark) await page.evaluate(`document.cookie = 'mark=1; max-age=9999'; localStorage.setItem('mark', '1')`);
      return { seen, applied: identityLedger.latest('p')!.device! };
    } finally { await pool.closeAll(); }
  };
  try {
    const one = await visit(true);
    assert.deepEqual([one.seen.memory, one.seen.worker], [8, [one.seen.cores, 8]]);
    assert.ok([6, 10, 14].includes(one.seen.cores) && [1920, 2560].includes(one.seen.screen[0]) && one.seen.screen[2] === 1);
    assert.deepEqual([one.applied.generation, one.applied.cores, one.applied.changed, one.applied.exit?.route], [1, one.seen.cores, undefined, 'http://127.0.0.1:7101']);
    const again = await visit(true);
    assert.deepEqual([again.seen.gpu, again.seen.screen, again.seen.cores, again.seen.local], [one.seen.gpu, one.seen.screen, one.seen.cores, '1'], 'the same exit: the same device with what sites stored');
    replaceProfiles(config, options(7102));
    const moved = await visit(false);
    assert.deepEqual([moved.applied.generation, moved.applied.changed, moved.seen.cookie, moved.seen.local], [2, 'exit', '', null]);
    assert.notDeepEqual([moved.seen.gpu, moved.seen.screen, moved.seen.cores], [one.seen.gpu, one.seen.screen, one.seen.cores]);
    assert.deepEqual(dropped, ['p']);
  } finally { site.close(); clean(root); }
});

test('device: set through configure, listed, and changed by the clock while the profile runs, in the same tab', async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' : findEngineExecutable('edge') ? 'edge' : undefined;
  if (!engine) { t.skip('No Chrome or Edge on this host'); return; }
  const root = temp('runtime'), settingsFile = join(root, 'settings.json'), form = join(root, 'form.json');
  const site = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<p>device</p>'); });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  writeFileSync(settingsFile, JSON.stringify({ uiLanguage: 'en', profiles: { p: { ...anon, engine, geo: 'US', proxy: 'direct' } } }));
  writeFileSync(form, JSON.stringify({ settingsFile, network: { checkEgress: false }, browser: { headless: true, userDataDir: root, restoreWorkspace: false, settleMs: 20 }, audit: { directory: join(root, 'audit'), captureScreenshots: false } }));
  const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true }), audit = new AuditLog(config.audit.directory);
  const capabilities = await createLocalCapabilities(config), runtime = new BrowserRuntime(config, audit, capabilities);
  const listed = async () => (await runtime.profiles('p'))[0] as { device?: { cores: number; generation: number; changed?: string }; persona?: { cores: number; screen: string } };
  try {
    await assert.rejects(runtime.reconfigureProfile('p', { device: 'cores' } as never), /Expected device as JSON or as/);
    await assert.rejects(runtime.reconfigureProfile('p', { device: { gpu: 'nothing' } } as never), /device\.gpu/);
    const said = async (device: string) => (await runtime.reconfigureProfile('p', { device } as never) as { note?: string }).note;
    assert.match(await said('gpu=random') ?? '', /a site that checks its functions can tell/, 'the choice says what it costs (#213)');
    const dpr = process.platform === 'darwin' ? 2 : 1.25, screen = `1536x864@${dpr}`;
    assert.equal(await said(`cores=6,10,14,18,22; screen=${screen}; change=1h; seed=a`), undefined);
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')).profiles.p.device, { cores: [6, 10, 14, 18, 22], screen, change: '1h', seed: 'a' });
    const { id } = await runAs(agent, () => runtime.tabs('new', undefined, url, { profile: 'p' })) as { id: number };
    const look = async () => await (await runtime.getPage(id)).evaluate(LOOK) as Seen;
    const one = await look(), first = await listed();
    assert.deepEqual([one.screen, first.device?.generation, first.device?.cores, first.persona?.cores, first.persona?.screen], [[1536, 864, dpr], 1, one.cores, one.cores, screen]);
    const file = personaFile(join(root, 'profiles', 'p')), stored = JSON.parse(readFileSync(file, 'utf8')) as DevicePersona;
    writeFileSync(file, JSON.stringify({ ...stored, createdAt: new Date(Date.now() - 3_700_000).toISOString() }));
    await runAs(agent, () => runtime.navigateAction(id, 'url', `${url}next`, { profile: 'p' }));
    const two = await look(), second = await listed();
    assert.deepEqual([second.device?.generation, second.device?.changed, two.screen], [2, 'interval', [1536, 864, dpr]]);
    assert.equal((await runtime.getPage(id)).url(), `${url}next`, 'the same tab');
    const applied = (await audit.read()).filter(event => event.action === 'persona.applied').map(event => (event.detail as { device?: { generation: number } }).device?.generation);
    assert.deepEqual([...new Set(applied)], [1, 2], 'an experiment reads what was shown from the ledger');
    await runtime.tabs('close', id);
    await runtime.reconfigureProfile('p', { device: '' } as never);
    assert.equal(deviceSettingsOf(config, 'p'), undefined);
  } finally { await runtime.close(); await capabilities.close?.(); site.close(); clean(root); }
});

test('device: live, the same route with another address starts over with a new device before any site is opened', async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('edge') ? 'edge' as const : undefined;
  if (!engine) { t.skip('No Chrome or Edge on this host'); return; }
  const root = temp('gateway');
  const config = configAt(root, { p: { ...anon, engine, geo: 'US', proxy: 'http://127.0.0.1:7103', device: { change: 'exit' } } }, { checkEgress: true }), book = openExits(config);
  let ip = '198.51.100.1';
  const start = async () => {
    const started = await launchStealthChromium({ config, profile: 'p', engine, userDir: join(root, 'profiles', 'p', `engine-${engine}`), managedProxyPort: async () => 0, readEcho: async () => JSON.stringify({ ip, country: 'US', timezone: 'America/Los_Angeles' }) });
    const page = await started.context.newPage();
    await page.goto('about:blank');
    await started.close();
    return onDisk(root, 'p');
  };
  try {
    const first = await start(), same = await start();
    assert.deepEqual([first.generation, first.exit?.seen, same.generation], [1, book.markOf(ip), 1]);
    assert.ok(!JSON.stringify(first).includes(ip), 'the file names no address (#342)');
    ip = '198.51.100.2';
    const moved = await start();
    assert.deepEqual([moved.generation, moved.exit?.seen], [2, book.markOf(ip)]);
    assert.equal(identityLedger.latest('p')?.device?.changed, 'exit');
  } finally { clean(root); }
});

test('#213 device: without a setting the machine\'s own card, `random` for another one; an account from before keeps its card, also over a session without the driver', async () => {
  const root = temp('own-card');
  try {
    const one = configAt(root, { p: {}, q: { device: { gpu: 'random' } } }), launch = async (config: AppConfig, profile: string, card = RTX) => {
      const { identity } = await launchIdentity({ config, profile, engine: 'chrome', engineChrome: '159.0.8154.112', host: HOST, hostPlatform: 'win32', readGpu: async () => card });
      assert(identity.mode === 'persona');
      return [identity.persona.gpu?.basis, identity.persona.webgl.unmaskedRenderer] as const;
    };
    assert.deepEqual(await launch(one, 'p'), ['host', RTX.renderer]);
    const drawn = await launch(one, 'q');
    assert.equal(drawn[0], 'family');
    // An account of 0.37 and before looks like this one without its setting.
    const later = configAt(root, { p: {}, q: {} });
    assert.deepEqual(await launch(later, 'q'), drawn);
    const basic = hostGpuOf({ glVendor: 'Google Inc. (Microsoft)', glRenderer: 'ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)' })!;
    assert.deepEqual(await launch(later, 'q', basic), ['host', basic.renderer], 'what the engine cannot show it does not claim');
    assert.deepEqual([onDisk(root, 'q').webgl.unmaskedRenderer, ...await launch(later, 'q')], [drawn[1], ...drawn], 'and the card is back with the driver');
    assert.deepEqual(await launch(configAt(root, { p: {}, q: { geo: 'JP' } }), 'q', basic), ['host', basic.renderer]);
    assert.deepEqual([onDisk(root, 'q').webgl.unmaskedRenderer, onDisk(root, 'q').geo.timezone], [drawn[1], 'Asia/Tokyo'], 'also when that start stored another place');
    assert.deepEqual(await launch(configAt(root, { p: {}, q: { device: { gpu: 'host' } } }), 'q'), ['host', RTX.renderer], 'unless this machine\'s own is asked for');
  } finally { clean(root); }
});

test('#213 device: the next device never looks like the last one while the settings leave a choice', async () => {
  const root = temp('differs');
  try {
    // The system is named, as above: it must not be that of the computer the test runs on.
    const windows = { ...anon, geo: 'US', personaOs: 'windows' as const, allowCrossOs: true };
    const config = configAt(root, {
      p: { ...windows, device: { screen: '1920x1080', cores: [8, 16], change: 'start' } }, q: { ...windows, device: { screen: '1920x1080', cores: 8, change: 'start' } },
      r: { ...windows, device: { screen: '1920x1080', change: 'start' } }
    });
    const cores: Record<string, number[]> = { p: [], q: [], r: [] }, looks: Record<string, string[]> = { p: [], q: [], r: [] };
    for (let n = 0; n < 12; n++) for (const profile of ['p', 'q', 'r']) {
      const { hardwareConcurrency, webgl } = await presented(config, profile);
      cores[profile].push(hardwareConcurrency);
      looks[profile].push(`${hardwareConcurrency} ${webgl.unmaskedRenderer}`);
      await changeDevice(config, profile, join(root, 'profiles', profile, 'engine-chrome'));
    }
    // On this system the card is this computer's and stays, so the cores change. For a system that is not this computer's the card is drawn too, and either will do.
    for (const [profile, what] of [['p', 'two choices'], ['r', 'the cores that come with the card']] as const) {
      assert.ok(looks[profile].every((item, n) => item !== looks[profile][n - 1]), `${what}: ${looks[profile].join(', ')}`);
    }
    if (process.platform === 'win32') assert.ok(cores.p.every((item, n) => item !== cores.p[n - 1]), `turn by turn: ${cores.p}`);
    assert.ok(new Set(cores.r).size > 2, 'not only two of them');
    assert.deepEqual([...new Set(cores.q)], [8], 'one choice: it stays, and nothing waits for another');
    assert.equal(onDisk(root, 'q').generation, 13);
  } finally { clean(root); }
});

test('device: a seed draws the same devices beside accounts that have all of them already', async () => {
  const roots = [temp('seed-alone'), temp('seed-beside')];
  try {
    const series = await Promise.all(roots.map(async (root, i) => {
      const others = Object.fromEntries(Array.from({ length: i ? 12 : 0 }, (_, n) => [`o${n}`, {}]));
      const config = configAt(root, { p: { ...anon, geo: 'US', personaOs: 'windows', allowCrossOs: true, device: { seed: 'arm-e', change: 'start', screen: '1920x1080' } }, ...others });
      for (const name of Object.keys(others)) await presented(configAt(root, { [name]: { device: { screen: '1920x1080' } } }), name);
      const out: unknown[] = [];
      for (let n = 0; n < 6; n++) {
        const { screen, hardwareConcurrency, webgl } = await presented(config, 'p');
        out.push([screen.width, hardwareConcurrency, webgl.unmaskedRenderer]);
        notePresented(config, 'p', 'direct', undefined);
        await changeDevice(config, 'p', join(root, 'profiles', 'p', 'engine-chrome'));
      }
      return out;
    }));
    assert.deepEqual(series[0], series[1]);
  } finally { roots.forEach(clean); }
});
