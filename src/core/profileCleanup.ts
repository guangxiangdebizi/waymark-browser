import { existsSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_PROFILE, profileDataDir } from '../profiles.js';
import { atomicRenameSync } from './atomicWrite.js';
import { removeTree } from './files.js';
import type { AppConfig } from './options.js';
import { fromRoot } from './paths.js';
import { PROFILE_STORE_FILE, ProfileStore, type PendingCleanup } from './profileStore.js';

/**
 * Removing a profile's folder in two steps (#114). The store notes the folder with what it is (device, inode and birth
 * time) before anything is removed; then the folder is moved aside and removed. A start that finds a note left by a
 * failed or interrupted removal tries again, but only on the folder it noted: a folder put in its place since, or a
 * link, is never removed.
 */
export type StoreConfig = Pick<AppConfig, 'settingsFile' | 'profiles' | 'proxy'> & { browser: Pick<AppConfig['browser'], 'userDataDir' | 'profilesRoot'> };

export const profileStoreFile = (config: Pick<AppConfig, 'settingsFile'>): string => join(dirname(resolve(config.settingsFile)), PROFILE_STORE_FILE);

/** What a path is, in a form that changes when it is swapped for another folder or a link. Undefined: nothing is there. */
export function directoryIdentity(path: string): string | undefined {
  let stat;
  try { stat = lstatSync(path, { bigint: true }); } catch { return undefined; }
  const kind = stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file';
  // Birth time where the file system keeps one; device and inode alone where it does not (0).
  return `${kind}:${stat.dev}:${stat.ino}${stat.birthtimeNs ? `:${stat.birthtimeNs}` : ''}`;
}

/** The folders Waymark made for named profiles; a folder a person chose (userDataDir) is theirs and is never removed. */
export function ownProfileRoots(config: StoreConfig): string[] {
  const root = fromRoot(config.browser.userDataDir), { profilesRoot } = config.browser;
  return [join(root, 'profiles'), ...(profilesRoot ? [fromRoot(profilesRoot), join(fromRoot(profilesRoot), 'profiles')] : [])];
}

export function insideOwnRoots(config: StoreConfig, dir: string): boolean {
  const target = resolve(dir);
  return ownProfileRoots(config).some(root => {
    const path = relative(resolve(root), target);
    return Boolean(path) && !path.startsWith('..') && !isAbsolute(path);
  });
}

/** Where a named profile keeps its data, or the default folder for a name no longer declared. */
export function folderOf(config: StoreConfig, name: string, options = config.profiles?.[name]): string {
  if (name === DEFAULT_PROFILE) throw new Error('The default profile has no folder of its own to remove.');
  return profileDataDir({ ...config, proxy: undefined, profiles: { ...config.profiles, [name]: options ?? {} } }, name);
}

export const sameFolder = (one: string, other: string): boolean => !relative(resolve(one), resolve(other));
/** The profile that the settings give this folder now. */
export function userOf(config: StoreConfig, dir: string): string | undefined {
  const known = { ...config, proxy: undefined };
  return Object.keys(known.profiles ?? {}).find(name => sameFolder(profileDataDir(known, name), dir));
}

export interface CleanupResult { profile: string; removed: boolean; pending?: boolean; kept?: string; error?: string }
const aside = (cleanup: Pick<PendingCleanup, 'dir' | 'id'>) => `${cleanup.dir}.purging-${cleanup.id}`;

/** The second step: the noted folder is moved aside, then removed. What cannot be done stays noted for the next start. */
export async function runCleanup(store: ProfileStore, config: StoreConfig, cleanup: PendingCleanup): Promise<CleanupResult> {
  const done = (result: Omit<CleanupResult, 'profile'>): CleanupResult => { store.finishCleanup(cleanup.id); return { profile: cleanup.profile, ...result }; };
  if (!insideOwnRoots(config, cleanup.dir)) return done({ removed: false, kept: `${cleanup.dir} is a folder you chose, so Waymark leaves it; remove it yourself when you no longer need it` });
  const moved = aside(cleanup);
  // A new profile of the same name may have a folder there while the one that was moved aside still waits.
  const places = [cleanup.dir, moved].filter(path => directoryIdentity(path)), place = places.find(path => directoryIdentity(path) === cleanup.identity) ?? places[0];
  if (!place) return done({ removed: true });
  const found = directoryIdentity(place), user = place === cleanup.dir ? userOf(config, place) : undefined;
  if (user && found === cleanup.identity) return done({ removed: false, kept: `profile ${user} uses ${place} now` });
  if (!cleanup.identity || found !== cleanup.identity || !found.startsWith('dir:')) {
    const error = `${place} is not the folder that was trashed (it was replaced or is a link), so it was not removed`;
    store.failCleanup(cleanup.id, error);
    return { profile: cleanup.profile, removed: false, pending: true, error };
  }
  try {
    if (place === cleanup.dir) atomicRenameSync(cleanup.dir, moved);
    await removeTree(moved, { maxRetries: 2 });
    return done({ removed: true });
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    store.failCleanup(cleanup.id, text);
    return { profile: cleanup.profile, removed: false, pending: true, error: text };
  }
}

/**
 * At a start, before any browser opens a profile: the removals that did not finish. The folders are moved aside before
 * this returns, so nobody opens them; removing them goes on meanwhile.
 */
export async function retryCleanups(config: StoreConfig): Promise<CleanupResult[]> {
  const file = profileStoreFile(config);
  if (!existsSync(file)) return [];
  const store = new ProfileStore(file);
  try { return await Promise.all(store.cleanups().map(cleanup => runCleanup(store, config, cleanup))); } finally { store.close(); }
}
