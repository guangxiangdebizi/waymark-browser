import { existsSync } from 'node:fs';
import { directoryIdentity, folderOf, insideOwnRoots, profileStoreFile, runCleanup, sameFolder, userOf, type CleanupResult } from '../../core/profileCleanup.js';
import { copiedOptions } from '../../core/profileSchema.js';
import { ProfileStore, type ProfileRecord, type TrashedProfile } from '../../core/profileStore.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { revealProfileOptions, saveSettings, sealProfileOptions } from '../../core/secrets/settingsSecrets.js';
import { declaredProfiles, settingsWriteTarget } from '../../core/settingsProvenance.js';
import { refusal, usage, WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE, isProfileName, profileDataDir, profileSettings, replaceProfiles, type ProfileOptions } from '../../profiles.js';
import { checkAssignable } from '../extensions/ExtensionStore.js';
import { initialBrowserMode, requireProfileKernel } from '../engine/browserModes.js';
import { forgetCookies } from '../hygiene/parkedCookies.js';
import { invalidateProfileCaches, noteConfiguredEngine } from './profileCaches.js';
import { assertWritableSettings, hasActiveTabs, readSettings } from './ProfileSettingsFile.js';
import type { RuntimeState } from './RuntimeState.js';
import { pendingSettings, syncSettings } from './SettingsSync.js';

/**
 * A profile's life beyond its settings (#114): made from a name alone, copied, grouped, put in the trash and taken back,
 * removed for good. The settings file stays the place a running profile's settings live (docs/profiles.md); the
 * profile store (src/core/profileStore.ts) keeps what the file cannot. Nothing here touches a profile that has tabs,
 * a browser at work or a person on it, and nothing removes a folder it did not note when the profile was trashed.
 */
type Config = RuntimeState['config'];
const stores = new Map<string, ProfileStore>();

/** Listing a card may happen without a server to close a store. Never adopt profiles just to look up groups. */
export function readProfileStore<T>(config: Config, read: (store: ProfileStore) => T): T | undefined {
  const file = profileStoreFile(config), shared = stores.get(file);
  if (shared) return read(shared);
  if (!existsSync(file)) return undefined;
  const store = new ProfileStore(file);
  try { return read(store); } finally { store.close(); }
}

/** The store of this instance. Profiles added to the settings file by hand, or before the store, get their record here. */
export function profileStoreOf(config: Config): ProfileStore {
  const file = profileStoreFile(config);
  let store = stores.get(file);
  if (!store) stores.set(file, store = new ProfileStore(file));
  // The settings say which profiles there are. One that is in the trash too was on its way when Waymark ended, or somebody put it back by hand.
  for (const { name, dir } of store.trashedProfiles()) if (Object.hasOwn(config.profiles ?? {}, name) && sameFolder(folderOf(config, name), dir)) store.untrash(name, true);
  const known = new Set(store.list().map(record => record.name));
  const added = Object.keys(config.profiles ?? {}).filter(name => !known.has(name));
  if (added.length) store.transaction(() => { for (const name of added) store!.register(name); });
  return store;
}

/** Without the look for new profiles that `profileStoreOf` does: every tab and every line of a listing asks this. */
export function habitSeedOf(config: Config, profile: string): number { return (stores.get(profileStoreFile(config)) ?? profileStoreOf(config)).habitSeed(profile); }

/** With the server that used it; the next use opens the file again. */
export function closeProfileStore(config: Config): void { const file = profileStoreFile(config); stores.get(file)?.close(); stores.delete(file); }
/** For tests and the restore of a backup. */
export function closeProfileStores(): void { for (const store of stores.values()) store.close(); stores.clear(); }

const busy = (name: string, what: string, reason = 'busy') => new WaymarkError('PROFILE_BUSY', `Profile ${name} ${what}, so it was not changed. Close open tabs in it or hand it back, then try again.`, { profile: name, reason });
const changed = (name: string, dir: string) => new WaymarkError('PROFILE_DIR_CHANGED',
  `The folder of profile ${name} (${dir}) is not the one that was trashed: it was moved, replaced or made a link since. Nothing was changed. Put the original folder back, or remove the profile from the trash by hand.`, { profile: name, dir });

/** Why a profile cannot go to the trash now, or nothing. Whoever asks for several sees it before anything happens (#238). */
export function whyNotTrash(s: RuntimeState, name: string): WaymarkError | undefined {
  if (name === DEFAULT_PROFILE) return refusal('default-profile', 'The default profile cannot be deleted.');
  if (!Object.hasOwn(s.config.profiles ?? {}, name)) return refusal('gone', `Unknown profile ${name}.`);
  if (Object.hasOwn(declaredProfiles(s.config) ?? {}, name)) return refusal('declared', `Profile ${name} is declared in a configuration file, not the settings file. Remove it there.`);
  if (s.updatingProfiles?.has(name) || s.openingProfiles?.has(name)) return busy(name, 'is being changed or opened');
  return hasActiveTabs(s, name) ? busy(name, 'has open tabs', 'open-tabs') : undefined;
}

export function assertNotTrashed(s: RuntimeState, name: string): void {
  if (readProfileStore(s.config, store => store.trashedProfile(name))) throw usage(`Profile ${name} is in the trash. Restore it, or purge it first to use the name again.`, { action: 'restore', profile: name });
}

function assertNewName(s: RuntimeState, name: unknown): asserts name is string {
  if (!isProfileName(name)) throw usage('A profile name is 1-32 lowercase letters, digits, "-" or "_".', { action: 'create', profile: 'shop-a' });
  if (name === DEFAULT_PROFILE || Object.hasOwn(s.config.profiles ?? {}, name)) throw usage(`There is a profile ${name} already. Pick another name.`);
  assertNotTrashed(s, name);
}

/** The profile's entry in the running configuration and in the settings file, or its removal from both (undefined). */
export function writeProfileEntry(s: RuntimeState, name: string, next: ProfileOptions | undefined): string {
  const path = settingsWriteTarget(s.config);
  assertWritableSettings(path);
  const original = { ...s.config.profiles };
  const profiles = { ...original };
  if (next) profiles[name] = next; else delete profiles[name];
  replaceProfiles(s.config, profiles);
  try {
    const data = readSettings(path);
    const saved = { ...(data.profiles ?? {}) };
    if (next) saved[name] = next; else delete saved[name];
    data.profiles = saved;
    saveSettings(secretsOf(s.config), path, data);
  } catch (error) { replaceProfiles(s.config, original); throw error; }
  if (next) noteConfiguredEngine(s.config, name, next);
  invalidateProfileCaches(s, name);
  // The pool that runs knows only the profiles it was told of, and whether one keeps sign-ins decides which nodes it may have.
  const proxy = profileSettings(s.config).profiles.get(name)?.proxy;
  s.pool?.setRoute(name, proxy?.kind === 'pool' ? proxy.selector : undefined);
  return path;
}

/** A change to a profile, in the ledger. */
export function record(s: RuntimeState, action: string, detail: Record<string, unknown>): void {
  s.audit?.record({ action: `profile.${action}`, status: 'success', detail });
}

export interface CreateRequest { template?: string; group?: string; externalId?: string; options?: ProfileOptions; anonymous?: boolean }

/** A name can be unused in settings but still own browser data on disk. */
export function newVisitor(config: RuntimeState['config'], name: string, options: ProfileOptions) {
  // Said first: a phone layout is only valid with it, and where its data lies is asked of valid settings.
  options.cookies = { ...options.cookies, anonymous: true };
  const profiles = { ...config.profiles, [name]: options };
  if (existsSync(profileDataDir({ ...config, profiles }, name))) throw usage('This profile already has stored data. Choose another account ID.');
}

/** A name is free as soon as its profile is removed for good; the folder may still wait to go, with the sign-ins in it. */
export async function clearFolder(s: RuntimeState, store: ProfileStore, name: string, options: ProfileOptions): Promise<void> {
  const dir = folderOf(s.config, name, options);
  for (const cleanup of store.cleanups().filter(item => sameFolder(item.dir, dir))) {
    const { error } = await runCleanup(store, s.config, cleanup);
    if (cleanup.identity && directoryIdentity(dir) === cleanup.identity) throw usage(`The folder of the profile that was removed is still there (${error}). Close what uses it and try again, or pick another name.`);
  }
}

/** A new profile. A name is all it needs; a template, group or key are extras. */
export async function createProfile(s: RuntimeState, name: unknown, request: CreateRequest = {}) {
  s.assertNotPaused?.();
  if (s.shards?.isEnabled()) throw usage('Add sharded profiles at restart.');
  await syncSettings(s);
  const store = profileStoreOf(s.config);
  assertNewName(s, name);
  if (request.externalId && store.byExternalId(request.externalId)) throw usage(`Profile ${store.byExternalId(request.externalId)!.name} has external id ${request.externalId} already.`);
  const template = request.template === undefined ? undefined : store.template(request.template);
  if (request.template !== undefined && !template) throw usage(`There is no template ${JSON.stringify(request.template)}. Templates: ${store.templates().map(item => item.name).join(', ') || 'none yet'}.`);
  const base = template ? revealProfileOptions(() => secretsOf(s.config), template.options, `templates.${template.name}`) : {};
  const options = { ...base, ...request.options };
  initialBrowserMode(s.config, options);
  if (options.browserMode === 'kernel') await requireProfileKernel(s.config);
  if (request.anonymous) newVisitor(s.config, name, options);
  if (options.extensions?.length) checkAssignable(s.config, options.extensions);
  await clearFolder(s, store, name, options);
  assertNewName(s, name);
  const settingsFile = writeProfileEntry(s, name, options);
  try { store.register(name, { group: request.group, externalId: request.externalId, template: template?.name }); }
  catch (error) { writeProfileEntry(s, name, undefined); throw error; }
  record(s, 'create', { profile: name, ...(template ? { template: template.name } : {}) });
  return { profile: name, created: true, settingsFile, ...(template ? { template: template.name } : {}), record: store.get(name) };
}

/** A new profile with another's settings and group. Its sign-ins, site data, folder and device stay with the original. */
export async function duplicateProfile(s: RuntimeState, source: string, to: unknown) {
  await syncSettings(s);
  const store = profileStoreOf(s.config);
  if (source !== DEFAULT_PROFILE && !Object.hasOwn(s.config.profiles ?? {}, source)) throw usage(`Unknown profile ${source}.`);
  const options = copiedOptions(source === DEFAULT_PROFILE ? {} : s.config.profiles![source]);
  if (options.label) options.label = `${options.label} (copy)`.slice(0, 24);
  const made = await createProfile(s, to, { options, group: store.get(source)?.group });
  return { ...made, duplicateOf: source, copied: 'settings', note: 'Sign-ins, site data and the device stay with the original; the copy draws its own device.' };
}

/** Out of the list and into the trash. The folder stays where it is, noted as it is now, so it can come back. */
export async function trashProfile(s: RuntimeState, name: string) {
  s.assertNotPaused?.();
  if (s.shards?.isEnabled()) throw usage('Delete sharded profiles at restart.');
  await syncSettings(s);
  const kept = whyNotTrash(s, name), options = s.config.profiles?.[name];
  if (kept || !options) throw kept ?? usage(`Unknown profile ${name}.`);
  const store = profileStoreOf(s.config);
  const meta: ProfileRecord | undefined = store.get(name), earlier = store.trashedProfile(name);
  if (earlier) throw usage(`The trash has an earlier profile ${name}, with another folder (${earlier.dir}). Purge that one first.`, { action: 'purge', profile: name });
  const dir = folderOf(s.config, name);
  s.updatingProfiles?.add(name);
  try {
    try {
      await (await s.profileContexts?.get(name))?.close();
      await s.externalEngines?.closeProfile(name);
    } catch { throw busy(name, 'could not finish closing its browser'); }
    forgetCookies(s.config, name);
    const entry = store.trash({ name, options: sealProfileOptions(secretsOf(s.config), options), dir, identity: directoryIdentity(dir), group: meta?.group, externalId: meta?.externalId });
    let settingsFile: string;
    try { settingsFile = writeProfileEntry(s, name, undefined); }
    catch (error) { store.untrash(name); throw error; }
    record(s, 'trash', { profile: name });
    return { profile: name, deleted: true, trashed: true, trashedAt: entry.trashedAt, settingsFile, restore: { action: 'restore', profile: name } };
  } finally { s.updatingProfiles?.delete(name); }
}

/** Whether the folder is still the one noted at the trash: present as it was, or absent as it was. */
function assertSameFolder(entry: TrashedProfile): void {
  if (directoryIdentity(entry.dir) !== entry.identity) throw changed(entry.name, entry.dir);
}

export function trashed(s: RuntimeState) {
  const store = profileStoreOf(s.config);
  return { trash: store.trashedProfiles().map(({ options: _options, ...entry }) => ({ ...entry, folderUnchanged: directoryIdentity(entry.dir) === entry.identity })),
    pendingRemovals: store.cleanups().map(({ identity: _identity, ...cleanup }) => cleanup) };
}

/** Back from the trash, under its own name, with its folder, settings, group and key. */
export async function restoreProfile(s: RuntimeState, name: string) {
  s.assertNotPaused?.();
  await syncSettings(s);
  const store = profileStoreOf(s.config);
  const entry = store.trashedProfile(name);
  if (!entry) throw usage(`There is no profile ${JSON.stringify(name)} in the trash.`, { action: 'trash' });
  if (Object.hasOwn(s.config.profiles ?? {}, name)) throw usage(`There is a profile ${name} again. Rename or delete it before restoring this one.`);
  assertSameFolder(entry);
  const options = revealProfileOptions(() => secretsOf(s.config), entry.options, `trash.${name}`);
  // The settings first: with the profile in both, the next start finishes this. In neither, its settings would be lost.
  const settingsFile = writeProfileEntry(s, name, options);
  try { if (store.trashedProfile(name)) store.untrash(name); }
  catch (error) { writeProfileEntry(s, name, undefined); throw error; }
  record(s, 'restore', { profile: name });
  return { profile: name, restored: true, settingsFile, record: store.get(name) };
}

/** Removed for good: first noted in the store with its folder, then the folder goes. A failure is tried again at the next start. */
export async function purgeProfile(s: RuntimeState, name: string): Promise<CleanupResult & { purged: true }> {
  await syncSettings(s);
  const store = profileStoreOf(s.config);
  const entry = store.trashedProfile(name);
  if (!entry) throw usage(`There is no profile ${JSON.stringify(name)} in the trash.`, { action: 'trash' });
  if (insideOwnRoots(s.config, entry.dir)) assertSameFolder(entry);
  // A folder that the settings file gives to a profile from the next start on is in use as well.
  const next = Object.fromEntries(Object.entries(s.config.profiles ?? {}).map(([other, options]) => [other, pendingSettings(s, other)?.next ?? options]));
  const user = userOf(s.config, entry.dir) ?? userOf({ ...s.config, profiles: next }, entry.dir);
  if (user) throw refusal('folder-in-use', `Profile ${user} uses this folder now (${entry.dir}), so it was not removed. Give that profile another folder first.`);
  const result = await runCleanup(store, s.config, store.purge(name));
  // Where the name is in use again, the saved sign-ins are those of the profile that has it.
  const forgotten = Object.hasOwn(s.config.profiles ?? {}, name) || await s.signIns.vault.forget(name).then(() => true, () => false);
  record(s, 'purge', { profile: name, removed: result.removed, ...(forgotten ? {} : { savedSignIns: 'kept, because the secret store cannot be opened now' }) });
  return { ...result, purged: true };
}
