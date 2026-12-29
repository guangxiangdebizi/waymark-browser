import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DEFAULT_PROFILE, profileDataDir } from '../../profiles.js';
import type { AppConfig, ProfileOptions } from '../options.js';
import { fromRoot } from '../paths.js';
import { keptOpen } from './handoverRecord.js';
import { covers, filesIn, matching, settingsFiles, STATE_REGISTRY, type Counts, type StateEntry, type StatePlaces } from './registry.js';

export type StateConfig = Pick<AppConfig, 'settingsFile' | 'taskDirectory' | 'profiles' | 'proxy'> & { audit: { directory: string }; browser: Pick<AppConfig['browser'], 'userDataDir' | 'profilesRoot'>; downloads?: { directory?: string } };

const folders = (parent: string): string[] => {
  try { return readdirSync(parent, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(parent, entry.name)); } catch { return []; }
};

function declaredProfiles(settingsFile: string): AppConfig['profiles'] {
  try { return (JSON.parse(readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '')) as Pick<AppConfig, 'profiles'>).profiles ?? {}; } catch { return {}; }
}

/** The folder of each account. A mistake in the settings of one, which no Waymark starts with, does not hide the others. */
function foldersOf(known: Pick<StateConfig, 'browser' | 'proxy'> & { profiles: Record<string, ProfileOptions> }): Array<[string, string]> {
  try { return Object.keys(known.profiles).map(name => [name, profileDataDir(known, name)]); } catch { /* one after the other below */ }
  return Object.entries(known.profiles).flatMap(([name, options]): Array<[string, string]> => {
    for (const given of [options, { userDataDir: options?.userDataDir }, {}]) {
      try { return [[name, profileDataDir({ ...known, profiles: { [name]: given } }, name)]]; } catch { /* with less of them */ }
    }
    return [];
  });
}

/** Works from a loaded configuration and from the bare JSON of one alike, so a stopped instance can be counted too. */
export function statePlaces(config: StateConfig): StatePlaces {
  const settingsFile = resolve(config.settingsFile), audit = resolve(config.audit.directory), records = dirname(audit);
  const tasks = resolve(config.taskDirectory ?? join(records, 'tasks'));
  const known = { browser: config.browser, proxy: undefined, profiles: { ...declaredProfiles(settingsFile), ...config.profiles } };
  const root = fromRoot(config.browser.userDataDir), { profilesRoot } = config.browser;
  const profiles: Record<string, string> = { [DEFAULT_PROFILE]: root };
  for (const [name, folder] of foldersOf(known)) profiles[name] = folder;
  // The folders of accounts that are no longer declared still hold their sign-ins.
  const seen = new Set(Object.values(profiles));
  for (const folder of [join(root, 'profiles'), ...(profilesRoot ? [fromRoot(profilesRoot), join(fromRoot(profilesRoot), 'profiles')] : [])].flatMap(folders)) {
    if (!seen.has(folder)) { seen.add(folder); profiles[Object.hasOwn(profiles, basename(folder)) ? `${basename(folder)} (${seen.size})` : basename(folder)] = folder; }
  }
  return { data: dirname(settingsFile), records, tasks, audit, skills: join(dirname(tasks), 'skills'), downloads: resolve(config.downloads?.directory ?? join(records, 'downloads')), settingsFile, profiles };
}

/** The folders in which Waymark replaces files that people would miss. */
export function writtenFolders(places: StatePlaces, registry: readonly StateEntry[] = STATE_REGISTRY): Set<string> {
  return new Set(registry.filter(({ keep, byBrowser }) => keep === 'must' && !byBrowser).flatMap(({ area, files }) => (area === 'profile' ? Object.values(places.profiles) : [places[area]])
    .flatMap(base => files.flatMap(pattern => matching(base, pattern.includes('/') ? dirname(pattern) : '.')))));
}

export interface StateFiles { entry: StateEntry; files: string[]; /** For a profile's own files: whose. */ profile?: string; /** A browser that stays open writes them now. */ open?: boolean }

/** The settings file may have any name; the others are where their entry says. */
export function stateFiles(places: StatePlaces, registry: readonly StateEntry[] = STATE_REGISTRY): StateFiles[] {
  return registry.flatMap((entry): StateFiles[] => {
    if (entry.area === 'profile') return Object.entries(places.profiles).map(([profile, folder]) => ({ entry, profile, files: filesIn(entry, folder), ...(entry.byBrowser && keptOpen(folder) ? { open: true } : {}) }));
    const found = entry.id === 'settings' ? settingsFiles(places) : filesIn(entry, places[entry.area]);
    return [{ entry, files: found }];
  });
}

export interface StoredItem { id: string; title: string; place: string; format: number; keep: StateEntry['keep']; sealed: boolean; files: number; counts: Counts; /** Counts of each profile's own files. */ profiles?: Record<string, Counts> }
export interface Inventory { items: StoredItem[]; /** Files in Waymark's folders that no entry covers. */ unknown: string[] }

function countOf(entry: StateEntry, files: string[]): Counts {
  if (!entry.count) return {};
  try { return entry.count(files); } catch { return { unreadable: null }; }
}

function sum(all: Counts[]): Counts {
  const total: Counts = {};
  for (const counts of all) for (const [name, value] of Object.entries(counts)) total[name] = value === null || total[name] === null ? null : (total[name] ?? 0) + value;
  return total;
}

/** What is stored, in numbers. No name of a site, no address and no secret is in it. */
export function takeInventory(places: StatePlaces, registry: readonly StateEntry[] = STATE_REGISTRY): Inventory {
  const found = stateFiles(places, registry);
  const items = registry.map((entry): StoredItem => {
    const own = found.filter(item => item.entry === entry);
    const each = own.map(({ profile, files, open }) => [profile, open ? { unreadable: null } : countOf(entry, files)] as const);
    const place = entry.area === 'profile' ? places.profiles[DEFAULT_PROFILE] : entry.id === 'settings' ? places.settingsFile : places[entry.area];
    return {
      id: entry.id, title: entry.title, place: entry.area === 'profile' || entry.id === 'settings' ? place : join(place, entry.files[0].replace(/\/?\*.*$/, '')),
      format: entry.format, keep: entry.keep, sealed: entry.sealed ?? false,
      files: own.reduce((all, { files }) => all + files.length, 0), counts: sum(each.map(([, counts]) => counts)),
      ...(entry.area === 'profile' && entry.count ? { profiles: Object.fromEntries(each) as Record<string, Counts> } : {})
    };
  });
  return { items, unknown: unknownFiles(places, registry) };
}

/** Waymark's own folders only: what a browser keeps in a profile is the browser's. */
function unknownFiles(places: StatePlaces, registry: readonly StateEntry[]): string[] {
  const own = [places.audit, places.tasks, places.skills, places.downloads, ...Object.values(places.profiles)].map(path => resolve(path));
  const here = (folder: string, areas: string[], inside = '') => {
    const entries = registry.filter(entry => areas.includes(entry.area));
    let list: string[]; try { list = readdirSync(join(folder, inside)); } catch { return []; }
    return list.filter(name => !covers(entries, inside + name)).map(name => join(folder, inside, name)).filter(path => path !== places.settingsFile && !own.includes(path) && !own.some(known => dirname(known) === path));
  };
  const beside = places.data === places.records ? here(places.data, ['data', 'records']) : [...here(places.data, ['data']), ...here(places.records, ['records'])];
  return [...beside.filter(path => basename(path) !== 'network'), ...here(places.data, ['data'], 'network/'), ...here(places.tasks, ['tasks']), ...here(places.audit, ['audit'])]
    // Files being written, and what another start of a development copy keeps in the same folder.
    .filter(path => !/\.tmp$|[\\/]\.[^\\/]+$/.test(path));
}

/** What `after` has less of. Numbers that could not be read on either side say nothing and are left out. */
export function lostBetween(before: Inventory, after: Inventory): string[] {
  const less = (label: string, old: Counts, now: Counts = {}) => Object.entries(old).flatMap(([name, count]) => {
    const left = Object.hasOwn(now, name) ? now[name] : Object.hasOwn(now, 'unreadable') ? null : 0;
    return count === null || left === null || left >= count ? [] : [`${label}: ${name} ${count} → ${left}`];
  });
  return before.items.filter(({ keep }) => keep === 'must').flatMap(old => {
    const now = after.items.find(item => item.id === old.id);
    if (!now) return [];
    if (old.profiles) return Object.entries(old.profiles).flatMap(([profile, counts]) => less(`${old.title} of ${profile}`, counts, now.profiles?.[profile]));
    return [...(old.files > 0 && now.files === 0 ? [`${old.title}: gone`] : []), ...less(old.title, old.counts, now.counts)];
  });
}
