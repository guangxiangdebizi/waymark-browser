import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostGeo } from '../src/browser/network/egressGeo.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { loadOrCreatePersona, peekPersona, personaFile, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const HOST = hostGeo('en-US', 'America/New_York');
const configAt = (root: string, profiles: Record<string, unknown>) =>
  ({ browser: { userDataDir: root }, network: { checkEgress: false }, profiles }) as unknown as AppConfig;
const launch = (config: AppConfig, profile: string) => launchIdentity({ config, profile, engine: 'chrome', host: HOST, hostPlatform: 'win32' });

/** A persona file as releases before #97 wrote it: any OS, up to 32 GiB, no hardware signature. */
function storeLegacy(root: string, name: string, platform: NodeJS.Platform, deviceMemory: number): { dir: string; stored: DevicePersona } {
  const made = loadOrCreatePersona(name, join(root, 'source', name), { hostPlatform: platform });
  const { hardwareSignature: _signature, allowCrossOs: _allow, ownSystem: _own, ...rest } = made;
  const stored = { ...rest, deviceMemory } as DevicePersona;
  const dir = join(root, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(personaFile(dir), JSON.stringify(stored));
  return { dir, stored };
}

test('profiles made before the same-OS rule still launch, with the device their sites already know', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-legacy-persona-'));
  try {
    const cases = [['mac-8', 'darwin', 8], ['mac-32', 'darwin', 32], ['win-16', 'win32', 16], ['linux-32', 'linux', 32]] as const;
    const config = configAt(root, Object.fromEntries(cases.map(([name]) => [name, {}])));
    for (const [name, platform, memory] of cases) {
      const { dir, stored } = storeLegacy(root, name, platform, memory);
      const peeked = peekPersona(name, dir, { hostPlatform: 'win32' });
      assert.equal(peeked.deviceMemory, 8, 'the listing shows what the launch will present');
      assert.deepEqual(JSON.parse(readFileSync(personaFile(dir), 'utf8')), stored, 'the listing writes nothing');

      const { identity } = await launch(config, name);
      assert.equal(identity.mode, 'persona');
      if (identity.mode !== 'persona') return;
      const { deviceMemory, allowCrossOs, hardwareSignature, geo: _geo, updatedAt: _at, ...kept } = identity.persona;
      const { deviceMemory: _memory, geo: _oldGeo, updatedAt: _oldAt, ...before } = stored;
      assert.deepEqual(kept, before, `${name} keeps its device`);
      assert.equal(deviceMemory, 8);
      assert.equal(allowCrossOs, platform === 'win32' ? undefined : true);
      assert.ok(hardwareSignature);

      const saved = readFileSync(personaFile(dir), 'utf8');
      await launch(config, name);
      assert.equal(readFileSync(personaFile(dir), 'utf8'), saved, 'migrated once');
    }
  } finally { removeDir(root); }
});

test('a current cross-OS persona is still refused, unless its profile allows it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-strict-persona-'));
  try {
    const config = configAt(root, { strict: {}, allowed: { allowCrossOs: true } });
    for (const name of ['strict', 'allowed']) loadOrCreatePersona(name, join(root, 'profiles', name), { hostPlatform: 'darwin' });
    await assert.rejects(launch(config, 'strict'), /CROSS_OS_DISALLOWED/);
    assert.equal((await launch(config, 'allowed')).identity.mode, 'persona');
  } finally { removeDir(root); }
});
