import { constants, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { appendFile, copyFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { swap, type SwapUnit } from '../browser/backup/restorer.js';
import { atomicRenameSync } from '../core/atomicWrite.js';
import { removeTree } from '../core/files.js';
import type { HostOsFamily } from '../core/personaSpec.js';
import type { JarCookie } from '../core/syncPorts.js';
import { WaymarkError } from '../errors.js';
import { safeEntryName } from '../core/archive/zip.js';
import { ContentStore, eachOf } from './content.js';
import { COOKIES, fileOf, type FileCache, IDENTITY_FILES, personaFor, SETTINGS, type SharedSettings, SITE, SITE_FILES, SITE_FOLDERS } from './payload.js';
import type { Tree, TreeFile } from './versions.js';

export interface Target { profileDir: string; /** The browser's own profile folder. */ browserDir: string; host: HostOsFamily }
export interface Placed { cookies: JarCookie[]; settings?: SharedSettings; files: FileCache }

/** Part of a version has not arrived: nothing of it was used. */
export class Incomplete extends Error { constructor(readonly path: string) { super(`${path} has not arrived completely`); this.name = 'Incomplete'; } }

const localPath = (target: Target, path: string): string | undefined => {
  const [top, folder] = path.split('/');
  if (top === SITE && (SITE_FOLDERS as readonly string[]).includes(folder)) return join(target.browserDir, ...path.split('/').slice(1));
  if (top === SITE && (SITE_FILES as readonly string[]).includes(folder)) return join(target.browserDir, folder);
  return (IDENTITY_FILES as readonly string[]).includes(path) ? join(target.profileDir, path) : undefined;
};

/**
 * Puts a version in the place of what a closed profile has (#123), the way a backup is restored: everything is fetched
 * and checked beside its place first, then each part is swapped in, and a failure puts every part back. What this
 * computer has already is copied from here and not fetched again.
 */
export async function placeVersion(tree: Tree, content: ContentStore, target: Target, cache: FileCache, stamp: string): Promise<Placed> {
  const units: SwapUnit[] = [], staged = (path: string) => `${path}.sync-${stamp}`, files: FileCache = {};
  for (const file of tree.files) if (!safeEntryName(file.path)) throw new WaymarkError('USAGE', `A version names ${JSON.stringify(file.path)}, which lies outside a profile. Nothing was changed.`, { reason: 'sync-damaged' });
  const folders = SITE_FOLDERS.map(folder => ({ folder, at: join(target.browserDir, folder) }));
  try {
    for (const { folder, at } of folders) {
      const has = tree.files.some(file => file.path.startsWith(`${SITE}/${folder}/`));
      if (has) mkdirSync(staged(at), { recursive: true });
      if (has || existsSync(at)) units.push({ target: at, staged: has ? staged(at) : '' });
    }
    for (const name of SITE_FILES) {
      const file = tree.files.find(item => item.path === `${SITE}/${name}`), at = join(target.browserDir, name);
      if (file || existsSync(at)) units.push({ target: at, staged: file ? staged(at) : '' });
      if (file) await stageFile(file, content, at, staged(at), cache);
    }
    await eachOf(tree.files.filter(file => file.path.startsWith(`${SITE}/`)), async file => {
      const { at } = folders.find(({ folder }) => file.path.startsWith(`${SITE}/${folder}/`)) ?? {};
      if (at) await stageFile(file, content, localPath(target, file.path)!, join(staged(at), ...file.path.split('/').slice(2)), cache);
    });
    for (const name of IDENTITY_FILES) {
      const data = await whole(tree, name, content);
      if (!data) continue;
      const at = join(target.profileDir, name);
      mkdirSync(target.profileDir, { recursive: true });
      writeFileSync(staged(at), name === 'persona.json' ? personaFor(target.host, data.toString('utf8')) : data, { mode: 0o600 });
      units.push({ target: at, staged: staged(at) });
    }
    const cookies = JSON.parse((await whole(tree, COOKIES, content) ?? Buffer.from('[]')).toString('utf8')) as JarCookie[];
    const settings = await whole(tree, SETTINGS, content);
    await exchange(units, stamp);
    for (const file of tree.files) {
      const at = file.pieces && localPath(target, file.path);
      if (at && existsSync(at)) { const { size, mtimeMs } = await stat(at); files[file.path] = [size, mtimeMs, file.pieces!]; }
    }
    return { cookies, ...(settings ? { settings: JSON.parse(settings.toString('utf8')) as SharedSettings } : {}), files };
  } finally { await removeTree(units.flatMap(unit => unit.staged || [])); }
}

async function whole(tree: Tree, path: string, content: ContentStore): Promise<Buffer | undefined> {
  if (!tree.files.some(file => file.path === path)) return undefined;
  const data = await fileOf(tree, path, content);
  if (!data) throw new Incomplete(path);
  return data;
}

async function stageFile(file: TreeFile, content: ContentStore, here: string, to: string, cache: FileCache): Promise<void> {
  mkdirSync(dirname(to), { recursive: true });
  if (file.data !== undefined) { await writeFile(to, Buffer.from(file.data, 'base64'), { mode: 0o600 }); return; }
  const known = cache[file.path];
  if (known && JSON.stringify(known[2]) === JSON.stringify(file.pieces) && existsSync(here)) {
    const { size, mtimeMs } = await stat(here);
    if (size === known[0] && mtimeMs === known[1]) { await copyFile(here, to, constants.COPYFILE_FICLONE); return; }
  }
  await writeFile(to, '', { mode: 0o600 });
  for (const id of file.pieces ?? []) {
    const piece = await content.get(id);
    if (!piece) throw new Incomplete(file.path);
    await appendFile(to, piece);
  }
}

async function exchange(units: SwapUnit[], stamp: string): Promise<void> {
  const swapped = swap(units, stamp, (from, to) => atomicRenameSync(from, to));
  if (swapped.failure) {
    const why = swapped.failure instanceof Error ? swapped.failure.message : String(swapped.failure);
    throw new WaymarkError('PROFILE_BUSY', `The newer version could not be put in place (${why}). ${swapped.stuck.length ? `What was there before is kept in ${swapped.stuck.join(', ')}.` : 'Everything was put back as it was.'}`, { reason: 'sync-place', ...(swapped.stuck.length ? { keptAside: swapped.stuck } : {}) });
  }
  await removeTree(swapped.aside);
}

/** What a process that was killed in the middle left beside the places. The version is put in place again, so none of it is needed. */
export async function clearLeftovers(target: Target, stamp: string): Promise<void> {
  for (const folder of [target.browserDir, target.profileDir]) {
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) if (name.endsWith(`.sync-${stamp}`) || name.endsWith(`.restore-rollback-${stamp}`)) await removeTree(join(folder, name));
  }
}
