import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { identityDir } from '../src/browser/persona/IdentityResolver.js';
import { geoForRegion, loadOrCreatePersona, personaFile, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import { personaCdpOverrides } from '../src/browser/persona/PersonaInjector.js';
import { macVersion, systemVersion, windowsVersion } from '../src/core/systemVersion.js';
import type { ConcreteEngine } from '../src/core/options.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// #316: a new account of the computer's own system names the version that system has, so a window of Chrome needs no
// override. One that exists keeps the version its sites know.
const VERSION = '159.0.8154.113';
const configAt = (root: string, headless: boolean, profile = {}) => ({ mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: root, headless }, profiles: { p: { geo: 'JP', ...profile } } }) as unknown as AppConfig;
async function launched(config: AppConfig, engine: ConcreteEngine): Promise<DevicePersona> {
  const { identity } = await launchIdentity({ config, profile: 'p', engine, engineChrome: VERSION, host: geoForRegion('US', 'host') });
  assert.equal(identity.mode, 'persona');
  return (identity as { persona: DevicePersona }).persona;
}
const told = (persona: DevicePersona) => { const said = personaCdpOverrides(persona).userAgentOverride; return 'userAgentMetadata' in said ? said.userAgentMetadata.platformVersion : 'its own'; };
function scene(run: (root: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'wm-own-system-'));
    identityLedger.clear();
    try { await run(root); } finally { identityLedger.clear(); removeDir(root); }
  };
}

test('the version of the system reads as Chrome names it', () => {
  const printed = (value: string) => `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\WindowsRuntime\\WellKnownContracts\r\n    Windows.Foundation.UniversalApiContract    REG_DWORD    ${value}\r\n\r\n`;
  assert.deepEqual(['0x130000', '0xf0000', '0xa0000', '0x0'].map(value => windowsVersion(printed(value))), ['19.0.0', '15.0.0', '10.0.0', undefined]);
  assert.equal(windowsVersion(''), undefined);
  const plist = (version: string) => `<dict>\n\t<key>ProductUserVisibleVersion</key>\n\t<string>1.2</string>\n\t<key>ProductVersion</key>\n\t<string>${version}</string>\n</dict>`;
  assert.deepEqual(['15.6.1', '26.1', '14'].map(value => macVersion(plist(value))), ['15.6.1', '26.1.0', '14.0.0']);
  assert.equal(macVersion('<dict></dict>'), undefined);
});

test('a new account says the version of this computer, and a window of Chrome says all of it itself', scene(async root => {
  const window = await launched(configAt(root, false), 'chrome'), real = await systemVersion(), stored = JSON.parse(readFileSync(personaFile(identityDir(configAt(root, false), 'p')), 'utf8')) as DevicePersona;
  if (process.platform === 'win32') assert.match(String(real), /^\d+\.\d+\.0$/);
  assert.equal(window.platformVersion, real ?? stored.platformVersion);
  assert.deepEqual([stored.ownSystem, stored.platformVersion, stored.engineOwnsUa], [true, window.platformVersion, undefined]);
  assert.equal(told(window), 'its own');
  assert.equal(window.userAgent, stored.userAgent.replace(/Chrome\/[\d.]+/, 'Chrome/159.0.0.0'), 'which is what the persona would say');
  // Where the browser would name itself or no brand at all, the persona says it, with the same version.
  const version = process.platform === 'linux' ? '' : window.platformVersion;
  assert.equal(told(await launched(configAt(root, true), 'chrome')), version, 'without a window');
  for (const engine of ['electron', 'chromium'] as const) assert.equal(told(await launched(configAt(root, false), engine)), version, engine);
}));

test('an account that exists keeps the version its sites know', scene(async root => {
  const config = configAt(root, false), dir = identityDir(config, 'p'), { ownSystem: _new, ...before } = loadOrCreatePersona('p', dir, { region: 'JP', chromeVersion: VERSION });
  writeFileSync(personaFile(dir), JSON.stringify({ ...before, platformVersion: '15.0.0' }, null, 2));
  await launched(config, 'chrome');
  const bytes = readFileSync(personaFile(dir), 'utf8');
  for (const engine of ['chrome', 'electron', 'chromium'] as const) for (const headless of [false, true]) {
    const persona = await launched(configAt(root, headless), engine);
    assert.deepEqual([persona.platformVersion, persona.engineOwnsUa, told(persona)], ['15.0.0', undefined, process.platform === 'linux' ? '' : '15.0.0'], `${engine}, headless ${headless}`);
  }
  assert.equal(readFileSync(personaFile(dir), 'utf8'), bytes);
}));

test('an account of another system says what it is', scene(async root => {
  const other = process.platform === 'darwin' ? 'windows' : 'macos';
  const foreign = await launched(configAt(root, false, { personaOs: other, allowCrossOs: true }), 'chrome');
  assert.deepEqual([foreign.ownSystem, foreign.engineOwnsUa], [undefined, undefined]);
  assert.equal(told(foreign), foreign.platformVersion);
}));

test('a phone laid over a new account is the phone', scene(async root => {
  const phone = await launched(configAt(root, false, { cookies: { anonymous: true }, device: { form: 'phone' } }), 'chrome');
  assert.equal(phone.os, 'Android');
  assert.equal(told(phone), phone.platformVersion);
}));
