import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { atomicWriteFileSync } from '../atomicWrite.js';
import { stateFiles } from './inventory.js';
import type { StateEntry, StatePlaces } from './registry.js';

export const COPIES = 'state-backups';
const INDEX = 'index.json', KEPT = 5;
const NAME = /^\d{8}T\d{6}Z-/;

/** Where a file belongs: its area and the path inside, so that a copy still fits after the whole folder has moved. */
interface Copied { area: StateEntry['area']; profile?: string; path: string; /** Absent: there was no such file, and going back removes it. */ copy?: string }

/** What a file or folder holds, as one hash: names and contents. */
function digest(path: string): string {
  const hash = createHash('sha256');
  const walk = (at: string, name: string) => {
    if (statSync(at).isDirectory()) { hash.update(`d:${name}\0`); for (const item of readdirSync(at).sort()) walk(join(at, item), `${name}/${item}`); }
    else hash.update(`f:${name}\0`).update(readFileSync(at)).update('\0');
  };
  walk(path, '');
  return hash.digest('hex');
}

/**
 * A file, a folder or a link, over what is there. Not fs.cpSync: Node 22 on Windows reads its paths in the wrong encoding,
 * so a folder below C:\Users\<a name that is not in ASCII> ended the process without a word.
 */
function copyAll(from: string, to: string): void {
  const kind = lstatSync(from);
  if (kind.isSymbolicLink()) {
    rmSync(to, { recursive: true, force: true });
    symlinkSync(realpathSync(from), to, statSync(from).isDirectory() ? 'junction' : 'file');
  } else if (kind.isDirectory()) {
    mkdirSync(to, { recursive: true, mode: kind.mode });
    for (const name of readdirSync(from)) copyAll(join(from, name), join(to, name));
  } else copyFileSync(from, to);
}

const folderOf = (places: StatePlaces, { area, profile }: Pick<Copied, 'area' | 'profile'>): string | undefined => area === 'profile' ? places.profiles[profile!] : places[area];

/** Copies what people would miss, before anything changes it. History and browser caches are not in it. */
export function copyState(places: StatePlaces, registry: readonly StateEntry[], from: string, to: string, absent: Array<Omit<Copied, 'copy'>>, now: Date): string {
  const root = join(places.data, COPIES), name = `${now.toISOString().replace(/[-:]|\.\d+/g, '')}-${from.replace(/[^\w.-]/g, '_')}`, folder = join(root, name);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const copied: Copied[] = [...absent];
  for (const { entry, files, profile, open } of stateFiles(places, registry.filter(({ keep }) => keep === 'must'))) {
    if (open) continue;
    for (const file of files) {
      const path = relative(folderOf(places, { area: entry.area, profile })!, file), copy = String(copied.length);
      copyAll(file, join(folder, copy));
      // A copy that differs from what it copies would only be found when it is needed (#114).
      if (digest(file) !== digest(join(folder, copy))) throw new Error(`the copy of ${file} does not match it`);
      copied.push({ area: entry.area, ...(profile === undefined ? {} : { profile }), path, copy });
    }
  }
  atomicWriteFileSync(join(folder, INDEX), JSON.stringify({ from, to, at: now.toISOString(), files: copied }, null, 2), { mode: 0o600 });
  for (const old of readdirSync(root).filter(item => NAME.test(item)).sort().slice(0, -KEPT)) rmSync(join(root, old), { recursive: true, force: true });
  return name;
}

/** Puts every file of a copy back where it belongs now. */
export function putBack(places: StatePlaces, name: string): number {
  const folder = join(places.data, COPIES, basename(name));
  const { files } = JSON.parse(readFileSync(join(folder, INDEX), 'utf8')) as { files: Copied[] };
  for (const item of files) {
    const base = folderOf(places, item);
    if (!base) continue;
    const target = join(base, item.path);
    // A journal beside a database belongs to the content that is being replaced.
    for (const suffix of ['-journal', '-wal', '-shm']) rmSync(target + suffix, { force: true });
    if (item.copy === undefined) { rmSync(target, { force: true }); continue; }
    mkdirSync(dirname(target), { recursive: true });
    copyAll(join(folder, item.copy), target);
  }
  return files.length;
}
