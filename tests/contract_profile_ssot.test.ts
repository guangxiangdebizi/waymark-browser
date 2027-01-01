import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { ExtensionStore } from '../src/browser/extensions/ExtensionStore.js';
import { closeProfileStores, createProfile, duplicateProfile, restoreProfile, trashProfile } from '../src/browser/session/ProfileLifecycle.js';
import { exportProfiles, importProfiles } from '../src/browser/session/ProfileTransfer.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { updateProfile } from '../src/browser/session/ProfileUpdate.js';
import { syncSettings } from '../src/browser/session/SettingsSync.js';
import { loadConfig } from '../src/config.js';
import { ZipWriter } from '../src/core/archive/zip.js';
import type { ProfileOptions } from '../src/core/options.js';
import { PROFILE_FIELD_NAMES, PROFILE_FIELDS, type ProfileField, type ProfileFieldName, withoutLogin } from '../src/core/profileSchema.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { noteDeclaredProfiles } from '../src/core/settingsProvenance.js';
import type { AppConfig } from '../src/types.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { removeDir } from './fixtures/removeDir.js';

/**
 * The profile field table (src/core/profileSchema.ts) is the only list of profile settings (#117). Every field it names
 * goes through each step of a profile's life here, and comes out as the table says: kept, copied by its forCopy rule,
 * exported, redacted or left out. A new field needs a sample below, or this file does not compile.
 */
function samples(root: string, extension: string): Record<ProfileFieldName, unknown> {
  return {
    label: 'Shop', color: '#1c7ed6', typing: 'slow', proxy: 'http://ann:hunter22@proxy.test:8080', directHosts: ['*.corp.example'], geo: 'US', engine: 'chromium', persona: 'on',
    languages: ['en-US', 'en'], device: { cores: 8, seed: 'contract' }, extensions: [extension], cookies: { anonymous: true }, isolation: { serviceWorkers: 'block' },
    rotateEgressOnDegraded: true, personaOs: 'linux', allowCrossOs: true, userDataDir: join(root, 'chosen-folder'), browserMode: 'compat'
  };
}

function lab(t: TestContext, name: string) {
  const root = mkdtempSync(join(tmpdir(), `wm-117-${name}-`));
  t.after(() => { closeProfileStores(); removeDir(root); });
  const settingsFile = join(root, 'data', 'settings.json');
  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile, JSON.stringify({ profiles: {} }));
  useSecretStore(fakeSecretStore(join(root, 'data'), join(root, 'os-keys')).store);
  const base = loadConfig('server', { quiet: true });
  const config = { ...base, settingsFile, profiles: {}, browser: { ...base.browser, userDataDir: join(root, 'data', 'profile'), profilesRoot: undefined } } as AppConfig;
  noteDeclaredProfiles(config);
  const state = {
    config, pages: new Map(), pageProfiles: new Map(), tabOwnership: new Map(), parked: new Map(), updatingProfiles: new Set<string>(), openingProfiles: new Map(),
    profileContexts: new Map(), externalEngines: { closeProfile: async () => undefined, activeState: () => ({ running: false, openTabs: 0 }) },
    assertNotPaused() {}, audit: { record: () => undefined }
  } as unknown as RuntimeState;
  const zip = new ZipWriter(join(root, 'ext.zip'));
  zip.add('manifest.json', Buffer.from(JSON.stringify({ manifest_version: 3, name: 'Contract', version: '1' })));
  zip.close();
  const extension = runAs(LOCAL_UI_ACTOR, () => new ExtensionStore(config).install(join(root, 'ext.zip'))).id;
  return { root, config, state, extension, file: () => readFileSync(settingsFile, 'utf8') };
}

const spec = (name: string) => (PROFILE_FIELDS as Record<string, ProfileField>)[name];
/** What a field's value becomes on each step, read from the table and nothing else. */
const expected = {
  copy: (name: string, value: unknown) => spec(name).forCopy ? spec(name).forCopy!(value) : name === 'label' ? `${value as string} (copy)` : value,
  exported: (name: string, value: unknown) => spec(name).exportable === 'no' ? undefined : spec(name).exportable === 'redacted' ? withoutLogin(value as string) : value
};
const shaped = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

test('#117 every profile field survives create, update, duplicate, trash, restore, export and import as the field table says', t => runAs(LOCAL_UI_ACTOR, async () => {
  const one = lab(t, 'one');
  const all = samples(one.root, one.extension);
  assert.deepEqual(Object.keys(all).sort(), [...PROFILE_FIELD_NAMES].sort(), 'each field of PROFILE_FIELDS needs a sample here');

  // configure takes no proxy login (it belongs in the settings file), so the proxy comes in with create.
  const configurable = Object.fromEntries(Object.entries(all).filter(([name]) => spec(name).configure && name !== 'proxy'));
  const created = Object.fromEntries(Object.entries(all).filter(([name]) => !Object.hasOwn(configurable, name)));
  await createProfile(one.state, 'shop', { options: created as ProfileOptions, group: 'Stores', externalId: 'crm-1' });
  await updateProfile(one.state, 'shop', configurable);
  assert.deepEqual(one.config.profiles!.shop, all, 'create, then update');
  assert.equal(one.file().includes('hunter22'), false, 'a secret field is sealed in the settings file');

  await duplicateProfile(one.state, 'shop', 'shop-copy');
  assert.deepEqual(one.config.profiles!['shop-copy'], shaped(Object.fromEntries(Object.entries(all).map(([name, value]) => [name, expected.copy(name, value)]))), 'duplicate');

  await trashProfile(one.state, 'shop');
  assert.equal(one.config.profiles!.shop, undefined);
  await restoreProfile(one.state, 'shop');
  assert.deepEqual(one.config.profiles!.shop, all, 'trash, then restore');

  const doc = await exportProfiles(one.state);
  const row = doc.profiles.find(item => item.name === 'shop')!;
  const exported = shaped(Object.fromEntries(Object.entries(all).map(([name, value]) => [name, expected.exported(name, value)])));
  assert.deepEqual(row.options, exported, 'export');
  assert.equal(JSON.stringify(doc).includes('hunter22'), false);
  assert.deepEqual([row.group, row.externalId], ['Stores', 'crm-1']);

  const two = lab(t, 'two');
  doc.profiles = doc.profiles.map(item => ({ ...item, options: { ...item.options, extensions: item.options.extensions ? [two.extension] : undefined } }));
  const result = await importProfiles(two.state, doc);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(two.config.profiles!.shop, { ...exported, extensions: [two.extension] }, 'import elsewhere');
}));

test('#117 a hand edit of the settings file keeps the proxy login of a profile running, not its sealed reference', t => runAs(LOCAL_UI_ACTOR, async () => {
  const one = lab(t, 'edit');
  await createProfile(one.state, 'shop', { options: { proxy: 'http://ann:hunter22@proxy.test:8080' } });
  const data = JSON.parse(one.file());
  assert.match(data.profiles.shop.proxy, /\{secret:login-[0-9a-f]{16}\}/);
  data.profiles.shop.label = 'Edited';
  writeFileSync(one.config.settingsFile, JSON.stringify(data));
  await syncSettings(one.state);
  assert.deepEqual(one.config.profiles!.shop, { proxy: 'http://ann:hunter22@proxy.test:8080', label: 'Edited' });
}));
