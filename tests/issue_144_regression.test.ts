import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { angleStrings, cardName, GPU_FAMILY_KEYS, gpuChoices, gpuFamilyOf, gpuFamilyOfRenderer, type GpuVendor } from '../src/core/gpuFamilies.js';
import { chromeDeviceMemory } from '../src/core/personaSpec.js';
import { hostGpuOf } from '../src/browser/engine/cdpEcho.js';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { probePage } from '../src/browser/persona/liveProbe.js';
import { loadOrCreatePersona, personaFile, settlePersonaDevice, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import type { HostGpu } from '../src/browser/persona/deviceTemplates.js';
import { buildEngineInitScript, personaCdpOverrides } from '../src/browser/persona/PersonaInjector.js';
import { startProbeFixture } from '../src/browser/persona/probeFixture.js';
import { validatePersona } from '../src/browser/persona/PersonaValidator.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = (name: string) => mkdtempSync(join(tmpdir(), `wm-144-${name}-`));
const WIN = { hostPlatform: 'win32' as const, hostRelease: '10.0.26100' };
const gpu = (name: string, id: string, label: string) => hostGpuOf({ glVendor: `Google Inc. (${label})`, glRenderer: `ANGLE (${label}, ${name} (0x0000${id}) Direct3D11 vs_5_0 ps_5_0, D3D11-32.0.15.8278)` })!;
const UHD = gpu('Intel(R) UHD Graphics', '9BC4', 'Intel'), RTX = gpu('NVIDIA GeForce RTX 5060', '2D05', 'NVIDIA'), BASIC = gpu('Microsoft Basic Render Driver', '008C', 'Microsoft');
const HOST = { country: 'US', region: 'US', timezone: 'America/New_York', locale: 'en-US', languages: ['en-US', 'en'], acceptLanguage: 'en-US,en;q=0.9', source: 'host' as const };
const configAt = (root: string, extra: Record<string, unknown> = {}) => ({ mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: root, headless: true }, ...extra }) as unknown as AppConfig;

test('#144: every card of an architecture is one the same WebGPU would name so', () => {
  for (const key of GPU_FAMILY_KEYS) {
    const [vendor, architecture] = key.split('/') as [GpuVendor, string];
    const { devices } = gpuChoices({ vendor, architecture })!;
    assert.ok(devices.length > 1, key);
    assert.equal(new Set(devices.map(item => item.deviceId)).size, devices.length, `${key}: no card twice`);
    for (const device of devices) {
      const { unmaskedRenderer } = angleStrings(vendor, device);
      assert.deepEqual([gpuFamilyOfRenderer(unmaskedRenderer), cardName(unmaskedRenderer)], [{ vendor, architecture }, device.name], `${key} ${device.name}`);
    }
  }
  for (const [renderer, name] of [
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)', 'Apple M3 Pro'], ['ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)', 'Mesa Intel(R) UHD Graphics 620'],
    ['ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4060/PCIe/SSE2, OpenGL 4.6.0)', 'NVIDIA GeForce RTX 4060'], ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', undefined], ['', undefined]
  ] as const) assert.equal(cardName(renderer), name);
  assert.deepEqual(UHD, { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics (0x00009BC4) Direct3D11 vs_5_0 ps_5_0, D3D11)', family: { vendor: 'intel', architecture: 'gen-9' } }, 'the driver version is not part of what pages read');
  assert.deepEqual(gpuFamilyOf(0x1002, 0x1638), { vendor: 'amd', architecture: 'gcn-5' });
  assert.equal(gpuFamilyOf(0x1002, 0x163f)?.architecture, 'rdna-2');
  assert.equal(gpuFamilyOfRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'), undefined);
  assert.deepEqual([4, 15.7, 31.8, 64, 1].map(gb => chromeDeviceMemory(gb * 2 ** 30)), [4, 16, 32, 32, 2]);
});

/** `count` profiles beside one another after their first launch on a machine with `card`. */
function settled(root: string, card: HostGpu, count: number, another: boolean): DevicePersona[] {
  return Array.from({ length: count }, (_, i) => {
    const dir = join(root, `p${i}`), born = { ...loadOrCreatePersona(`p${i}`, dir, { ...WIN, profilesRoot: root }), deviceMemory: 32 };
    assert.deepEqual(born.gpu, { basis: 'unsettled' });
    const persona = settlePersonaDevice(born, card, root, another);
    writeFileSync(personaFile(dir), JSON.stringify(persona));
    assert.deepEqual(persona.screen, born.screen, 'the window was opened for this screen');
    assert.equal(validatePersona(persona, { hostPlatform: 'win32' }).ok, true);
    assert.equal(settlePersonaDevice(persona, card, root, another), persona, 'nothing changes at the next launch');
    assert.equal(settlePersonaDevice(persona, undefined, root, another), persona, 'nor when the engine tells nothing');
    return persona;
  });
}

test('#213: a new persona shows this machine\'s own card, by no script; its screen and cores are its own', () => {
  const root = temp('own');
  try {
    const made = settled(root, UHD, 24, false);
    for (const persona of made) {
      assert.deepEqual([persona.gpu, persona.webgl.unmaskedRenderer], [{ basis: 'host', vendor: 'intel', architecture: 'gen-9', own: true }, UHD.renderer]);
      assert.ok([4, 8, 12].includes(persona.hardwareConcurrency), 'cores of the machines this card sits in');
      assert.equal(buildEngineInitScript(persona), '', 'nothing is replaced in the page');
    }
    assert.equal(new Set(made.map(item => item.hardwareSignature)).size, made.length, 'no device twice while a screen or a core count is free');
    const moved = settlePersonaDevice(made[0], RTX, root);
    assert.deepEqual([moved.gpu?.architecture, moved.webgl.unmaskedRenderer], ['blackwell', RTX.renderer], 'another machine: the card of that one');
    assert.deepEqual([moved.screen, moved.hardwareConcurrency, moved.visitorId], [made[0].screen, made[0].hardwareConcurrency, made[0].visitorId], 'and the rest stays');
    const bare = settlePersonaDevice(moved, BASIC, root);
    assert.deepEqual([bare.webgl.unmaskedRenderer, settlePersonaDevice(bare, RTX, root).webgl.unmaskedRenderer], [BASIC.renderer, RTX.renderer], 'without the driver what the engine shows then, and the card again with it');
  } finally { removeDir(root); }
});

test('#213: an account that 0.37 gave a card gets that one back after a start without the driver, which 0.37 had stored', () => {
  const root = temp('given');
  try {
    // As 0.37.0 drew them for these names on a machine with an RTX 5060.
    for (const [name, card] of [['p0', 'RTX 5080'], ['p1', 'RTX 5080'], ['p2', 'RTX 5070 Laptop GPU'], ['p3', 'RTX 5070 Ti']] as const) {
      const born = loadOrCreatePersona(name, join(root, name), { ...WIN });
      const stored = { ...born, gpu: { basis: 'host' as const }, webgl: { ...born.webgl, unmaskedVendor: BASIC.vendor, unmaskedRenderer: BASIC.renderer } };
      assert.equal(settlePersonaDevice(stored, BASIC), stored);
      const back = settlePersonaDevice(stored, RTX);
      assert.deepEqual([cardName(back.webgl.unmaskedRenderer), back.gpu], [`NVIDIA GeForce ${card}`, { basis: 'family', vendor: 'nvidia', architecture: 'blackwell' }]);
      assert.deepEqual([back.hardwareConcurrency, back.screen, back.visitorId], [born.hardwareConcurrency, born.screen, born.visitorId], 'nothing else moves');
      const elsewhere = settlePersonaDevice(back, UHD);
      assert.deepEqual([elsewhere.gpu?.basis, elsewhere.gpu?.architecture], ['family', 'gen-9'], 'on another machine it is given one of that, as before');
      assert.equal(settlePersonaDevice(elsewhere, RTX).webgl.unmaskedRenderer, back.webgl.unmaskedRenderer);
    }
  } finally { removeDir(root); }
});

test('#144: with `random` it is given another card of the same architecture, each a different one, and keeps it', () => {
  const root = temp('settle');
  try {
    const made = settled(root, UHD, 12, true);
    for (const persona of made) {
      assert.deepEqual(persona.gpu, { basis: 'family', vendor: 'intel', architecture: 'gen-9' });
      assert.deepEqual(gpuFamilyOfRenderer(persona.webgl.unmaskedRenderer), UHD.family);
      assert.equal(settlePersonaDevice(persona, UHD, root), persona, 'also once the setting is gone, and as every persona from before #213');
    }
    assert.equal(new Set(made.map(item => item.hardwareSignature)).size, made.length, 'no device twice');
    assert.equal(new Set(made.map(item => item.webgl.unmaskedRenderer)).size, made.length, 'nor a card while others are free');
    const moved = settlePersonaDevice(made[0], RTX, root, true);
    assert.deepEqual([moved.gpu?.basis, moved.gpu?.architecture], ['family', 'blackwell'], 'another machine: a card of that one');
    const asked = settlePersonaDevice(settlePersonaDevice(loadOrCreatePersona('late', join(root, 'late'), { ...WIN }), UHD, root), UHD, root, true);
    assert.equal(asked.gpu?.basis, 'family', 'one that had this machine\'s card gets another when it is asked for');
  } finally { removeDir(root); }
});

test('#213: on a Mac the own chip decides the cores; `random` draws among the chips', () => {
  const root = temp('mac');
  try {
    const mac = { hostPlatform: 'darwin' as const, hostRelease: '24.2.0' };
    const chip = (name: string): HostGpu => hostGpuOf({ glVendor: 'Google Inc. (Apple)', glRenderer: `ANGLE (Apple, ANGLE Metal Renderer: Apple ${name}, Unspecified Version)` })!;
    const born = loadOrCreatePersona('m', join(root, 'm'), mac);
    for (const [name, cores] of [['M1', [8]], ['M4 Max', [10, 12, 14]], ['M7', [10, 12, 14]]] as const) {
      const own = settlePersonaDevice(born, chip(name));
      assert.deepEqual([own.gpu?.basis, own.webgl.unmaskedRenderer], ['host', chip(name).renderer]);
      assert.ok((cores as readonly number[]).includes(own.hardwareConcurrency), `${name}: ${own.hardwareConcurrency}`);
      assert.equal(buildEngineInitScript(own), '');
    }
    assert.equal(settlePersonaDevice(born, chip('M1'), undefined, true).gpu?.basis, 'family');
  } finally { removeDir(root); }
});

test('#144: an unknown card is presented as it is; a persona from before keeps the card its sites know', () => {
  const root = temp('host');
  try {
    const born = loadOrCreatePersona('p', join(root, 'p'), { ...WIN });
    const rare = gpu('NVIDIA GeForce RTX 9999', '9999', 'NVIDIA');
    const own = settlePersonaDevice(born, rare);
    assert.deepEqual([own.gpu?.basis, own.webgl.unmaskedRenderer], ['host', rare.renderer]);
    assert.equal(buildEngineInitScript(own), '', 'nothing is replaced in the page');
    const silent = settlePersonaDevice(born, undefined);
    assert.deepEqual(silent.gpu, { basis: 'host', own: true });
    assert.equal(settlePersonaDevice(silent, rare).webgl.unmaskedRenderer, rare.renderer);
    assert.deepEqual([settlePersonaDevice(born, rare, undefined, true).gpu?.basis, settlePersonaDevice(own, rare, undefined, true)], ['host', own], 'there is no other card to draw, today and at the next launch');
    const { gpu: _gpu, ...old } = born;
    assert.equal(settlePersonaDevice(old as DevicePersona, RTX), old);
    assert.ok(buildEngineInitScript(old as DevicePersona).includes(born.webgl.unmaskedRenderer));
  } finally { removeDir(root); }
});

test('#144: the screen goes by script only where the engine cannot give it exactly', () => {
  const root = temp('scale');
  try {
    const persona = { ...settlePersonaDevice(loadOrCreatePersona('p', root, { ...WIN }), UHD), chromeMajor: '159' };
    const byScript = (target: 'page' | 'iframe' | 'worker', scale?: number, more: Partial<DevicePersona> = {}) => buildEngineInitScript({ ...persona, ...more }, target, scale).includes('devicePixelRatio');
    assert.deepEqual([byScript('page'), byScript('page', 2), byScript('iframe'), byScript('worker', 1.3)], [false, false, false, false]);
    assert.deepEqual([byScript('page', 1.3), byScript('iframe', 1.3), byScript('iframe', 1, { chromeMajor: '156' })], [true, true, true]);
    assert.equal(byScript('page', 1.3, { windowHasDpr: true }), false, 'a window with the persona\'s own scale needs none');
  } finally { removeDir(root); }
});

test('#144: Chrome gets a reduced User-Agent, Edge keeps its own, and an exit in Vietnam gives Vietnamese', async () => {
  const root = temp('ua');
  identityLedger.clear();
  try {
    const config = configAt(root, { profiles: { c: { geo: 'VN' }, e: { geo: 'VN' } } });
    const launch = async (profile: string, engine: 'chrome' | 'edge') => {
      const { identity } = await launchIdentity({ config, profile, engine, engineChrome: '159.0.8154.112', host: HOST, hostPlatform: 'win32', readGpu: async () => RTX });
      assert(identity.mode === 'persona');
      return identity.persona;
    };
    const chrome = personaCdpOverrides(await launch('c', 'chrome')), edge = personaCdpOverrides(await launch('e', 'edge'));
    assert.match(chrome.userAgentOverride.userAgent, /Chrome\/159\.0\.0\.0 Safari\/537\.36$/);
    assert.equal((chrome.userAgentOverride as { userAgentMetadata: { fullVersion: string } }).userAgentMetadata.fullVersion, '159.0.8154.112', 'the client hints carry the full version');
    assert.deepEqual(edge.userAgentOverride, { userAgent: '', acceptLanguage: 'vi-VN,vi,en-US,en' });
    assert.deepEqual([chrome.timezoneId, chrome.locale], ['Asia/Ho_Chi_Minh', 'vi-VN']);
    assert.ok(chrome.geolocationOverride && 'latitude' in chrome.geolocationOverride, 'and a place there');
  } finally { identityLedger.clear(); removeDir(root); }
});

test('#144 #213: live, every surface tells of one device, the same after a restart and another one per profile; no function is replaced', async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('edge') ? 'edge' as const : undefined;
  if (!engine) { t.skip('No Chrome or Edge on this host'); return; }
  const root = temp('live');
  identityLedger.clear();
  const config = configAt(root, { profiles: { a: { engine, geo: 'VN' }, b: { engine, geo: 'US' }, c: { engine, geo: 'US', device: { gpu: 'random' } } } });
  // Where the computer has no graphics card, there is no other one to draw.
  const drawn = () => (JSON.parse(readFileSync(personaFile(join(root, 'profiles', 'c')), 'utf8')) as DevicePersona).gpu?.basis === 'family';
  const look = async (profile: string) => {
    const pool = new ExternalEnginePool(config, async () => 0), fixture = await startProbeFixture();
    try {
      const page = await pool.openPage(profile, engine, () => undefined);
      const report = await probePage({ page, fixture, profile, engine, isProxied: false });
      assert.deepEqual(report.checks.filter(item => item.status === 'fail'), [], profile);
      assert.doesNotMatch(await page.evaluate('navigator.userAgent') as string, /Headless/);
      const natives = report.checks.find(item => item.id === 'natives')!;
      assert.deepEqual([...new Set(natives.actual as string[])], profile === 'c' && drawn() ? ['getParameter'] : [], `${profile}: only a card that is not this machine's takes a script`);
      await page.mouse.move(60, 60);
      await page.evaluate("addEventListener('wheel', e => { window.wheelSeen = e.deltaY; }, { passive: true })");
      await page.mouse.wheel(0, 90);
      assert.equal(await page.evaluate('new Promise(done => { const look = () => window.wheelSeen === undefined ? setTimeout(look, 20) : done(window.wheelSeen); look(); })'), 90, 'a wheel event is as long as it was sent, at any DPR');
      return await page.evaluate(`(async () => { const e = await probeHarness.collectMain(); return JSON.stringify([e.webgl, e.webgpu, e.hardwareConcurrency, e.screen, e.dpr, e.languages, e.timezone]); })()`) as string;
    } finally { await pool.closeAll(); await fixture.close(); }
  };
  try {
    const [a, b, c] = await Promise.all([look('a'), look('b'), look('c')]), cardOf = (surfaces: string) => (JSON.parse(surfaces) as [{ renderer: string }])[0].renderer;
    assert.notEqual(a, b);
    assert.equal(await look('a'), a);
    const stored = (name: string) => JSON.parse(readFileSync(personaFile(join(root, 'profiles', name)), 'utf8')) as DevicePersona;
    assert.deepEqual([stored('a').gpu?.basis, stored('b').gpu?.basis, cardOf(a)], ['host', 'host', cardOf(b)]);
    if (drawn()) assert.deepEqual([stored('c').gpu?.basis, cardOf(c)], ['family', stored('c').webgl.unmaskedRenderer]);
  } finally {
    identityLedger.clear();
    try { removeDir(root); } catch { /* Edge's crash handler can hold a file */ }
  }
});
