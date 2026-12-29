import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { closeProfileStores, createProfile, duplicateProfile, profileStoreOf, purgeProfile, restoreProfile, trashed, trashProfile } from '../src/browser/session/ProfileLifecycle.js';
import { updateProfile } from '../src/browser/session/ProfileUpdate.js';
import { exportProfiles, importProfiles, saveTemplate, setGroup } from '../src/browser/session/ProfileTransfer.js';
import { registerRuntimeState } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { loadConfig } from '../src/config.js';
import { directoryIdentity, folderOf, profileStoreFile, retryCleanups } from '../src/core/profileCleanup.js';
import { noteDeclaredProfiles } from '../src/core/settingsProvenance.js';
import { ProfileStore } from '../src/core/profileStore.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { statePlaces, takeInventory } from '../src/core/state/inventory.js';
import { STATE_REGISTRY } from '../src/core/state/registry.js';
import { prepareState } from '../src/core/state/upgrade.js';
import { WaymarkError } from '../src/errors.js';
import { attachProfileApi } from '../src/http/profileApi.js';
import type { AppConfig } from '../src/types.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { removeDir } from './fixtures/removeDir.js';

function lab(t: TestContext, profiles: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wm-114-'));
  t.after(() => { closeProfileStores(); removeDir(root); });
  const settingsFile = join(root, 'data', 'settings.json');
  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile, JSON.stringify({ profiles }));
  useSecretStore(fakeSecretStore(join(root, 'data'), join(root, 'os-keys')).store);
  const base = loadConfig('server', { quiet: true });
  const config = { ...base, settingsFile, profiles: {}, browser: { ...base.browser, userDataDir: join(root, 'data', 'profile'), profilesRoot: undefined } } as AppConfig;
  // As loadConfig notes it: no configuration file declares a profile; they are all the settings file's.
  noteDeclaredProfiles(config);
  config.profiles = structuredClone(profiles) as AppConfig['profiles'];
  const pages = new Map<number, Page>(), pageProfiles = new Map<number, string>();
  const forgotten: string[] = [];
  const state = {
    signIns: { vault: { forget: async (name: string) => { forgotten.push(name); } } }, config, pages, pageProfiles, tabOwnership: new Map(), parked: new Map(), updatingProfiles: new Set<string>(), openingProfiles: new Map(),
    profileContexts: new Map(), externalEngines: { closeProfile: async () => undefined, activeState: () => ({ running: false, openTabs: 0 }) },
    assertNotPaused() {}, audit: { record: () => undefined }
  } as unknown as RuntimeState;
  const openTab = (profile: string) => { pages.set(1, { isClosed: () => false } as unknown as Page); pageProfiles.set(1, profile); };
  const settings = () => JSON.parse(readFileSync(settingsFile, 'utf8')) as { profiles: Record<string, Record<string, unknown>> };
  return { root, config, state, forgotten, openTab, closeTabs: () => { pages.clear(); pageProfiles.clear(); }, settings, folder: (name: string) => folderOf(config, name) };
}

const code = (expected: string) => (error: unknown) => error instanceof WaymarkError && error.code === expected;

test('#114 closing a standalone runtime releases its profile store, not another runtime\'s', async t => {
  const one = lab(t), other = lab(t);
  const runtime = new BrowserRuntime(one.config, new AuditLog(join(one.root, 'audit')), createLocalCapabilities(one.config));
  const store = profileStoreOf(one.config), sibling = profileStoreOf(other.config);
  await runtime.close();
  assert.throws(() => store.list(), /not open|closed/i);
  assert.deepEqual(sibling.list(), []);
});

test('#114 configure cannot reuse the folder reserved by a trashed profile', async t => {
  const { state, settings } = lab(t, { shop: { label: 'Work' } });
  await trashProfile(state, 'shop');
  await assert.rejects(updateProfile(state, 'shop', { label: 'Replacement' }), /trash/i);
  assert.deepEqual(settings().profiles, {});
  await restoreProfile(state, 'shop');
  assert.equal(settings().profiles.shop.label, 'Work');
});

test('#114 an import cannot race a deletion and report an update that the deletion discards', async t => {
  const { state, settings } = lab(t, { shop: { label: 'Work' } });
  const closing = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  state.externalEngines.closeProfile = async () => { closing.resolve(); await proceed.promise; };
  const trash = trashProfile(state, 'shop');
  await closing.promise;
  const result = await importProfiles(state, [{ name: 'shop', options: { label: 'Lost' } }, { name: 'other' }]);
  proceed.resolve();
  await trash;
  assert.deepEqual([result.created, result.updated, result.failed.map(row => row.name)], [['other'], [], ['shop']]);
  await restoreProfile(state, 'shop');
  assert.equal(settings().profiles.shop.label, 'Work');
});

test('#114 a browser that refuses to close keeps its profile out of the trash', async t => {
  const { state, settings } = lab(t, { shop: { label: 'Work' } });
  state.externalEngines.closeProfile = async () => { throw new Error('close failed'); };
  await assert.rejects(trashProfile(state, 'shop'), code('PROFILE_BUSY'));
  assert.equal(settings().profiles.shop.label, 'Work');
  assert.equal(trashed(state).trash.length, 0);
  assert.equal(state.updatingProfiles.has('shop'), false);
});

test('#114 the first start with the store keeps every profile of settings.json and electron-settings.json, after a checked copy', t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-114-'));
  t.after(() => removeDir(root));
  const data = join(root, 'data');
  mkdirSync(join(data, 'profile'), { recursive: true });
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ profiles: { shop: {}, us: { proxy: 'pool:region:US' } } }));
  writeFileSync(join(data, 'electron-settings.json'), JSON.stringify({ profiles: { desk: { label: 'Desk' }, shop: { color: '#1c7ed6' } } }));
  writeFileSync(join(data, 'profile', 'waymark-state.json'), JSON.stringify({ version: 1, app: '0.32.0', formats: { exits: 2 }, upgrades: [] }));
  const config = { settingsFile: join(data, 'electron-settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: join(data, 'profile') } };
  const before = readFileSync(join(data, 'settings.json'), 'utf8');

  const start = prepareState(config, { version: '0.33.0' })!;
  assert.deepEqual(start.upgraded!.changed, ['profile-store']);
  const store = new ProfileStore(join(data, 'profiles.sqlite'));
  assert.deepEqual(store.list().map(record => record.name).sort(), ['desk', 'shop', 'us']);
  store.close();
  assert.equal(readFileSync(join(data, 'settings.json'), 'utf8'), before, 'an older release still finds every profile in the settings');
  const copy = join(data, 'state-backups', start.upgraded!.copy!);
  const index = JSON.parse(readFileSync(join(copy, 'index.json'), 'utf8')) as { files: Array<{ path: string; copy?: string }> };
  assert.deepEqual(index.files.filter(file => file.copy !== undefined && file.path.endsWith('settings.json')).map(file => file.path).sort(), ['electron-settings.json', 'settings.json'], 'both settings files are in the copy');
  assert.ok(index.files.some(file => file.path === 'profiles.sqlite' && file.copy === undefined), 'going back removes the new store');
  assert.equal(takeInventory(statePlaces(config)).items.find(item => item.id === 'profile-store')!.counts.profileRecords, 3);
  assert.equal(prepareState(config, { version: '0.33.0' })!.upgraded, undefined, 'the next start adopts nothing');
});

test('#114 an adoption that fails is taken back with the rest', t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-114-'));
  t.after(() => removeDir(root));
  const data = join(root, 'data');
  mkdirSync(join(data, 'profile'), { recursive: true });
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ profiles: { shop: {} } }));
  const config = { settingsFile: join(data, 'settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: join(data, 'profile') } };
  const registry = STATE_REGISTRY.map(entry => entry.id === 'profile-store' ? { ...entry, adopt: () => { writeFileSync(join(data, 'profiles.sqlite'), 'half'); throw new Error('disk full'); } } : entry);
  assert.throws(() => prepareState(config, { version: '0.33.0', registry }), /disk full.*put back/s);
  assert.equal(existsSync(join(data, 'profiles.sqlite')), false);
  assert.equal(existsSync(join(data, 'profile', 'waymark-state.json')), false);
});

test('#114 a name is all a new profile needs; a copy keeps settings and group, not the folder or the device seed', async t => {
  const { state, settings } = lab(t, { shop: { label: 'Shop', userDataDir: '/elsewhere/shop', device: { gpu: 'RTX 5070', seed: 'abc' } } });
  const made = await createProfile(state, 'fresh');
  assert.equal(made.created, true);
  assert.deepEqual(settings().profiles.fresh, {});
  assert.ok(profileStoreOf(state.config).get('fresh')!.createdAt);
  await assert.rejects(createProfile(state, 'fresh'), /already/);
  await assert.rejects(createProfile(state, 'Bad Name'), /lowercase/);

  setGroup(state, 'shop', 'eu');
  const copy = await duplicateProfile(state, 'shop', 'shop-2');
  assert.equal(copy.duplicateOf, 'shop');
  assert.deepEqual(settings().profiles['shop-2'], { label: 'Shop (copy)', device: { gpu: 'RTX 5070' } });
  assert.equal(profileStoreOf(state.config).get('shop-2')!.group, 'eu');

  saveTemplate(state, 'eu-shop', 'shop');
  await createProfile(state, 'shop-3', { template: 'eu-shop', group: 'eu' });
  assert.deepEqual(settings().profiles['shop-3'], { label: 'Shop', device: { gpu: 'RTX 5070' } });
});

test('#114 trash and restore: a running profile is refused, the folder comes back only if it is the same one', async t => {
  const { state, settings, openTab, closeTabs, folder, forgotten } = lab(t, { shop: { proxy: 'http://u:secret-pw@127.0.0.1:7890' } });
  mkdirSync(join(folder('shop'), 'Default'), { recursive: true });
  writeFileSync(join(folder('shop'), 'Default', 'Cookies'), 'cookies');
  openTab('shop');
  await assert.rejects(trashProfile(state, 'shop'), code('PROFILE_BUSY'));
  closeTabs();

  const gone = await trashProfile(state, 'shop');
  assert.equal(gone.trashed, true);
  assert.equal(settings().profiles.shop, undefined);
  assert.equal(state.config.profiles?.shop, undefined);
  assert.deepEqual(trashed(state).trash.map(entry => [entry.name, entry.folderUnchanged]), [['shop', true]]);
  assert.doesNotMatch(readFileSync(profileStoreFile(state.config)).toString('latin1'), /secret-pw/, 'the trash keeps the password sealed');
  await assert.rejects(createProfile(state, 'shop'), /in the trash/);

  const back = await restoreProfile(state, 'shop');
  assert.equal(back.restored, true);
  assert.equal(state.config.profiles?.shop?.proxy, 'http://u:secret-pw@127.0.0.1:7890');
  assert.match(String(settings().profiles.shop.proxy), /\{secret:login-/);

  await trashProfile(state, 'shop');
  renameSync(folder('shop'), `${folder('shop')}-moved`);
  mkdirSync(folder('shop'));
  await assert.rejects(restoreProfile(state, 'shop'), code('PROFILE_DIR_CHANGED'));
  await assert.rejects(purgeProfile(state, 'shop'), code('PROFILE_DIR_CHANGED'));
  removeDir(folder('shop'));
  symlinkSync(`${folder('shop')}-moved`, folder('shop'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(purgeProfile(state, 'shop'), code('PROFILE_DIR_CHANGED'), 'a link in its place is not the folder');
  rmSync(folder('shop'));
  renameSync(`${folder('shop')}-moved`, folder('shop'));

  assert.deepEqual(forgotten, [], 'in the trash it keeps its saved sign-ins');
  const purged = await purgeProfile(state, 'shop');
  assert.deepEqual([purged.purged, purged.removed, existsSync(folder('shop'))], [true, true, false]);
  assert.deepEqual(forgotten, ['shop']);
  assert.deepEqual(trashed(state), { trash: [], pendingRemovals: [] });
});

test('#114 a removal that fails is noted and finished at the next start, never on another folder', async t => {
  const { state, config, folder } = lab(t, { shop: {}, other: {} });
  mkdirSync(join(folder('shop'), 'Default'), { recursive: true });
  await trashProfile(state, 'shop');
  const store = profileStoreOf(config), id = store.cleanups().length + 1;
  // Something holds the place the folder is moved to: the removal cannot finish now.
  mkdirSync(join(`${folder('shop')}.purging-${id}`, 'held'), { recursive: true });
  const failed = await purgeProfile(state, 'shop');
  assert.deepEqual([failed.removed, failed.pending], [false, true]);
  assert.equal(existsSync(folder('shop')), true);
  assert.equal(store.cleanups()[0].attempts, 1);

  removeDir(`${folder('shop')}.purging-${id}`);
  closeProfileStores();
  assert.deepEqual((await retryCleanups(config)).map(result => [result.profile, result.removed]), [['shop', true]]);
  assert.equal(existsSync(folder('shop')), false);

  mkdirSync(folder('other'), { recursive: true });
  await trashProfile(state, 'other');
  const swapped = profileStoreOf(config).purge('other');
  removeDir(folder('other'));
  mkdirSync(join(folder('other'), 'someone-else'), { recursive: true });
  closeProfileStores();
  assert.match(String((await retryCleanups(config))[0].error), /not the folder that was trashed/);
  assert.equal(existsSync(join(folder('other'), 'someone-else')), true);
  const reopened = new ProfileStore(profileStoreFile(config));
  assert.equal(reopened.cleanups()[0].id, swapped.id);
  reopened.close(); // Windows does not remove a file that is open
});

test('a profile the settings name is not in the trash as well, wherever a crash or somebody by hand left it', async t => {
  const { state, config, settings, folder, forgotten } = lab(t, { shop: { label: 'Shop' }, blog: {} }), own = folder('shop');
  mkdirSync(join(own, 'Default'), { recursive: true });
  setGroup(state, 'shop', 'eu');
  const before = settings().profiles, write = (profiles: Record<string, unknown>) => writeFileSync(config.settingsFile, JSON.stringify({ profiles }));
  await trashProfile(state, 'shop');
  // The power went before the settings were written: the profile is in both, and Waymark starts again.
  write(before);
  config.profiles = structuredClone(before) as AppConfig['profiles'];
  closeProfileStores();
  assert.deepEqual(trashed(state).trash, []);
  assert.equal(profileStoreOf(config).get('shop')?.group, 'eu');
  assert.equal((await trashProfile(state, 'shop')).trashed, true, 'and it can be deleted again');

  // One with a folder of its own under the same name is another profile, and the one in the trash keeps what it has.
  const other = join(dirname(config.settingsFile), 'elsewhere');
  write({ shop: { userDataDir: other }, blog: {} });
  await assert.rejects(trashProfile(state, 'shop'), /earlier profile shop.*Purge/s);
  // A profile that was given its folder by hand: nothing removes it now.
  write({ shop: { userDataDir: other }, blog: { userDataDir: own } });
  await assert.rejects(purgeProfile(state, 'shop'), /blog uses this folder/);
  assert.equal(existsSync(join(own, 'Default')), true);
  write({ shop: { userDataDir: other }, blog: {} });
  assert.equal((await purgeProfile(state, 'shop')).removed, true);
  assert.deepEqual(forgotten, [], 'the saved sign-ins are those of the profile that has the name now');
});

test('a crash while a profile comes back from the trash loses neither the profile nor its settings', async t => {
  const { state, config, settings } = lab(t, { shop: { label: 'Shop', proxy: 'http://127.0.0.1:7890' } });
  setGroup(state, 'shop', 'eu');
  await trashProfile(state, 'shop');
  const store = profileStoreOf(config), real = store.untrash.bind(store);
  // Whatever is written by the time the store lets go of its entry has to be enough to start from.
  let there: string[] = [];
  store.untrash = (...args) => { there = Object.keys(settings().profiles); return real(...args); };
  await restoreProfile(state, 'shop');
  assert.deepEqual(there, ['shop']);
  assert.deepEqual([settings().profiles.shop.proxy, profileStoreOf(config).get('shop')?.group], ['http://127.0.0.1:7890', 'eu']);
});

test('a folder that could not be removed is not the next profile\'s, neither with what is in it nor to be removed later', async t => {
  const { state, config, folder } = lab(t, { shop: {} }), dir = folder('shop'), cookies = join(dir, 'Default', 'Cookies');
  mkdirSync(dirname(cookies), { recursive: true });
  writeFileSync(cookies, 'of the profile before');
  await trashProfile(state, 'shop');
  const id = profileStoreOf(config).cleanups().length + 1, held = `${dir}.purging-${id}`;
  mkdirSync(join(held, 'held'), { recursive: true });
  assert.equal((await purgeProfile(state, 'shop')).pending, true);
  // The name is free, and its folder is still held by something.
  await assert.rejects(createProfile(state, 'shop'), /folder of the profile that was removed.*another name/s);
  assert.match((await importProfiles(state, [{ name: 'shop' }])).failed[0].error, /folder of the profile that was removed/);
  removeDir(held);
  await createProfile(state, 'shop');
  assert.equal(existsSync(cookies), false, 'the sign-ins of the profile before are gone');

  // As an earlier version left it: the note, and a profile that has signed in there since.
  mkdirSync(dirname(cookies), { recursive: true });
  writeFileSync(cookies, 'of the profile now');
  const store = profileStoreOf(config);
  store.addCleanup('shop', { dir, identity: directoryIdentity(dir) });
  closeProfileStores();
  assert.match(String((await retryCleanups(config))[0].kept), /profile shop uses/);
  assert.equal(readFileSync(cookies, 'utf8'), 'of the profile now');
  assert.deepEqual(trashed(state).pendingRemovals, []);
});

test('#114 export has no secret; the same import twice changes nothing; a bad row fails alone', async t => {
  const { state, settings } = lab(t, { shop: { proxy: 'http://u:pw-123@127.0.0.1:7890', label: 'Shop', userDataDir: '/mine/shop' } });
  setGroup(state, 'shop', 'eu');
  const doc = await exportProfiles(state);
  assert.doesNotMatch(JSON.stringify(doc), /pw-123|\/mine\/shop/);
  assert.deepEqual(doc.profiles[0], { name: 'shop', group: 'eu', options: { proxy: 'http://127.0.0.1:7890', label: 'Shop' }, omitted: ['proxy login', 'userDataDir'] });

  const again = await importProfiles(state, doc);
  assert.deepEqual([again.created, again.updated, again.unchanged], [[], [], ['shop']], 'importing its own export keeps the password and the folder');
  assert.equal(state.config.profiles?.shop?.proxy, 'http://u:pw-123@127.0.0.1:7890');

  const rows = [{ externalId: 'crm-1', name: 'lead-a', group: 'leads', options: { label: 'Lead A' } }, { name: 'lead-b', options: { geo: 'Atlantis' } }, { name: 'lead-c', options: { color: '#2f9e44' } }];
  const first = await importProfiles(state, rows);
  assert.deepEqual([first.created, first.failed.map(item => item.row)], [['lead-a', 'lead-c'], [1]]);
  assert.match(first.failed[0].error, /geo/);
  assert.equal(settings().profiles['lead-b'], undefined, 'the bad row left nothing behind');
  const second = await importProfiles(state, [{ ...rows[0], name: 'other-name' }, rows[2]]);
  assert.deepEqual([second.created, second.unchanged], [[], ['lead-a', 'lead-c']], 'the same external id lands on the same profile');
  assert.equal(profileStoreOf(state.config).list().length, 3);
  await assert.rejects(importProfiles(state, { formatVersion: 9, profiles: [] }), /formatVersion/);
});

test('#114 REST: a profile with open tabs is a 409, and a name alone makes one', async t => {
  const { state, openTab } = lab(t, { shop: {} });
  registerRuntimeState(state as unknown as { tabOwnership: object });
  const app = express();
  app.use(express.json());
  attachProfileApi(app, { tabOwnership: state.tabOwnership } as never);
  const server = createServer(app).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const send = (method: string, path: string, body?: unknown) => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const made = await send('POST', '/api/profiles', { name: 'fresh' });
  assert.equal(made.status, 200);
  assert.equal((await made.json() as { created: boolean }).created, true);
  openTab('shop');
  const refused = await send('DELETE', '/api/profiles/shop');
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, 'PROFILE_BUSY');
  assert.deepEqual(readdirSync(dirname(state.config.settingsFile)).filter(name => name.startsWith('profiles.sqlite')).length > 0, true);
});
