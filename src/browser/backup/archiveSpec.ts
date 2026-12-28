import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { ENCRYPTED_ARTIFACT_REGISTRY } from '../../core/secrets/artifacts.js';
import type { SecretKind } from '../../core/secrets/SecretCipher.js';
import { matching, type StatePlaces } from '../../core/state/registry.js';

/**
 * What a backup holds (#116): one list of what people would miss, by area, and the names that never go in. Everything
 * else stays out, so a browser cache of tens of GB, a lock file or a plaintext key cannot slip in. The sealed files
 * come from src/core/secrets/artifacts.ts, so a new kind of secret is backed up the day it is sealed.
 *
 * A unit is what a restore swaps as one: a file, or a folder whose files belong together (a LevelDB, a skill).
 */
export type BackupArea = 'data' | 'records' | 'tasks' | 'audit' | 'skills' | 'profile';
export type UnitKind = 'file' | 'folder' | 'sqlite';
export interface SpecLine { area: BackupArea; files: string[]; kind: UnitKind; /** Only in a backup for this machine: it is bound to its key store. */ localOnly?: true }

const CHROMIUM = ['Default', 'engine-*/Default'];
export const ARCHIVE_SPEC: readonly SpecLine[] = [
  { area: 'data', files: ['settings.json', 'electron-settings.json', 'ui-config.json', 'network/assignments.json', 'sync/computer.json', 'sync/places.json'], kind: 'file' },
  { area: 'data', files: ['profiles.sqlite'], kind: 'sqlite' },
  { area: 'data', files: ['extensions/*'], kind: 'folder' },
  // The list of keys and sealed files: useless without this machine's key store, which a portable backup replaces.
  { area: 'data', files: ['secrets/keyring.json'], kind: 'file', localOnly: true },
  { area: 'records', files: ['workflow-breakers.json'], kind: 'file' },
  { area: 'tasks', files: ['schedules-*.sqlite', 'access-*.sqlite'], kind: 'sqlite' },
  // One folder for each schedule: the files of its runs, and results too large for their records.
  { area: 'tasks', files: ['schedules-*-files/*'], kind: 'folder' },
  { area: 'skills', files: ['*'], kind: 'folder' },
  { area: 'audit', files: ['declarative-scripts.json'], kind: 'file' },
  { area: 'profile', files: ['waymark-instance.json', 'persona.json', 'persona-mode.json', 'engine-mode.json', 'waymark-workspace.json', 'waymark-login-policy.json', 'waymark-sync.json', 'Local State', 'engine-*/Local State',
    ...CHROMIUM.map(base => `${base}/Bookmarks`)], kind: 'file' },
  { area: 'profile', files: ['Cookies', 'Network/Cookies', ...CHROMIUM.flatMap(base => [`${base}/Cookies`, `${base}/Network/Cookies`]), 'engine-*/cookies.sqlite'], kind: 'sqlite' },
  // Newer Chromes keep Local Storage in one SQLite file (seen in 159).
  { area: 'profile', files: CHROMIUM.map(base => `${base}/LocalStorage`), kind: 'sqlite' },
  { area: 'profile', files: ['Local Storage', 'IndexedDB', ...CHROMIUM.flatMap(base => [`${base}/Local Storage`, `${base}/IndexedDB`])], kind: 'folder' }
];

/** Never in a backup, wherever they are: caches Waymark or the browser makes again, locks, files being written, keys. */
export const EXCLUDED_NAMES: ReadonlySet<string> = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache', 'LOCK', 'SingletonLock', 'SingletonSocket', 'SingletonCookie', 'waymark-userdata.lock']);
export const excluded = (name: string): boolean => EXCLUDED_NAMES.has(name) || /\.(tmp|key|lock)$|-journal$|^\./.test(name);

export interface SealedPlace { area: BackupArea; profile?: string; path: string; kind: SecretKind }

/** Each sealed file of this instance, with where it belongs (the secret store's own list). */
export function sealedPlaces(places: StatePlaces): SealedPlace[] {
  return ENCRYPTED_ARTIFACT_REGISTRY.flatMap(({ kind, folders, file }): SealedPlace[] => {
    const inData = folders({ dataDir: places.data, profileDirs: [] });
    if (inData.length) return inData.map(folder => ({ area: 'data', path: relative(places.data, join(folder, file)).replaceAll('\\', '/'), kind }));
    return Object.keys(places.profiles).map(profile => ({ area: 'profile', profile, path: file, kind }));
  });
}

export interface Unit { area: BackupArea; profile?: string; path: string; kind: UnitKind }
const folderOf = (places: StatePlaces, unit: Pick<Unit, 'area' | 'profile'>): string => unit.area === 'profile' ? places.profiles[unit.profile!] : places[unit.area];
export const unitPath = (places: StatePlaces, unit: Pick<Unit, 'area' | 'profile' | 'path'>): string => join(folderOf(places, unit), ...unit.path.split('/'));

/** The units of this instance that a backup takes, each once. */
export function unitsOf(places: StatePlaces, { portable }: { portable: boolean }): Unit[] {
  const units = new Map<string, Unit>();
  const add = (unit: Unit) => { const key = `${unit.area}:${unit.profile ?? ''}:${unit.path}`; if (!units.has(key)) units.set(key, unit); };
  for (const line of ARCHIVE_SPEC) {
    if (line.localOnly && portable) continue;
    const owners = line.area === 'profile' ? Object.keys(places.profiles) : [undefined];
    for (const profile of owners) {
      const folder = folderOf(places, { area: line.area, profile });
      for (const pattern of line.files) for (const path of matching(folder, pattern)) {
        let stat;
        try { stat = lstatSync(path); } catch { continue; }
        if (stat.isSymbolicLink() || excluded(path.split(/[\\/]/).at(-1)!)) continue;
        if (line.kind === 'folder' ? !stat.isDirectory() : !stat.isFile()) continue;
        add({ area: line.area, ...(profile === undefined ? {} : { profile }), path: relative(folder, path).replaceAll('\\', '/'), kind: line.kind });
      }
    }
  }
  return [...units.values()];
}

const goesIn = (entry: Dirent): boolean => !excluded(entry.name) && !entry.isSymbolicLink();

/** The files of a folder unit, relative to it, without what is excluded and without links. Holds up its thread: a backup has one of its own. */
export function filesOfFolder(folder: string): string[] {
  const found: string[] = [];
  const walk = (at: string, prefix: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (!goesIn(entry)) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(at, entry.name), path);
      else if (entry.isFile()) found.push(path);
    }
  };
  walk(folder, '');
  return found.sort();
}

/** The same list for whoever serves others meanwhile. A folder that is not there has none. */
export async function filesInFolder(folder: string, prefix = ''): Promise<string[]> {
  const found: string[] = [];
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; });
  for (const entry of entries.filter(goesIn)) {
    if (entry.isDirectory()) for (const path of await filesInFolder(join(folder, entry.name), `${prefix}${entry.name}/`)) found.push(path);
    else if (entry.isFile()) found.push(prefix + entry.name);
  }
  return prefix ? found : found.sort();
}
