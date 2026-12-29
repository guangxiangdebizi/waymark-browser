import { readFileSync, statSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { filesInFolder } from '../browser/backup/archiveSpec.js';
import { personaOsToFamily, type HostOsFamily } from '../core/personaSpec.js';
import type { ProfileOptions } from '../core/options.js';
import { PROFILE_FIELDS } from '../core/profileSchema.js';
import type { JarCookie } from '../core/syncPorts.js';
import { ContentStore, eachOf, PIECE_BYTES } from './content.js';
import { contentId, fingerprint, type SyncKeys } from './keys.js';
import type { Tree, TreeFile } from './versions.js';

/**
 * What of a profile travels (#123), under names that no engine and no system owns, so that Chrome on one computer
 * and Chromium on another go on with the same sign-ins:
 *
 *   cookies.json                    as DevTools gives them: neither DPAPI nor the Keychain has to open them elsewhere
 *   site/Local Storage, site/IndexedDB, site/LocalStorage   what sites store, as the browser's profile has it; the last
 *                                   is one SQLite file that newer Chromes (seen in 159) keep in place of the first
 *   persona.json, persona-mode.json      the device its sites know
 *   settings.json                   the profile's settings, its extensions by id, and its group
 *
 * Caches, locks, tokens, the ledger, downloads and everything else of the computer stay where they are.
 */
export const COOKIES = 'cookies.json', SETTINGS = 'settings.json', SITE = 'site';
export const SITE_FOLDERS = ['Local Storage', 'IndexedDB'] as const;
/** With what SQLite has not written into the file itself yet: there after a browser that ended badly. */
export const SITE_FILES = ['LocalStorage', 'LocalStorage-wal', 'LocalStorage-journal'] as const;
export const IDENTITY_FILES = ['persona.json', 'persona-mode.json'] as const;
/** Smaller files are written into the list itself: most of a LevelDB's files are, and each would be a file to sync. */
const INLINE_BYTES = 1024;

export interface SharedSettings { options: ProfileOptions; group?: string; /** Settings that name something of that computer and stayed there. */ here?: string[] }
export type Source = { path: string } & ({ file: string } | { data: Buffer });
/** What was read of a file and what it is called in the storage, so that an unchanged file is not read again. */
export type FileCache = Record<string, [size: number, mtimeMs: number, pieces: string[]]>;

/** The database's own log of what it did, written anew at each start. */
const NOISE = /(?:^|\/)LOG(?:\.old)?$/;

/** The files of a profile whose browser is closed. `browserDir`: the browser's own profile folder. */
export async function sourcesOf(profileDir: string, browserDir: string, cookies: JarCookie[], settings?: SharedSettings): Promise<Source[]> {
  const site: Source[] = [];
  for (const folder of SITE_FOLDERS) for (const path of await filesInFolder(join(browserDir, folder))) if (!NOISE.test(path)) site.push({ path: `${SITE}/${folder}/${path}`, file: join(browserDir, folder, ...path.split('/')) });
  const single = SITE_FILES.filter(name => sizeOf(join(browserDir, name)) > 0).map(name => ({ path: `${SITE}/${name}`, file: join(browserDir, name) }));
  const identity = IDENTITY_FILES.flatMap(name => { try { return [{ path: name, data: Buffer.from(withoutHost(readFileSync(join(profileDir, name), 'utf8'))) }]; } catch { return []; } });
  return [{ path: COOKIES, data: Buffer.from(JSON.stringify(sorted(cookies))) }, ...(settings ? [{ path: SETTINGS, data: Buffer.from(JSON.stringify(settings)) }] : []), ...identity, ...site, ...single]
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

const keyOf = (cookie: JarCookie) => JSON.stringify([cookie.domain, cookie.path, cookie.name, cookie.partitionKey ?? null]);
const sorted = (cookies: JarCookie[]) => [...cookies].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1)).map(cookie => Object.fromEntries(Object.entries(cookie).sort(([a], [b]) => (a < b ? -1 : 1))));

/** Puts what the storage lacks there and gives the list of files. `cache` is changed to what was found. */
export async function buildTree(sources: Source[], content: ContentStore, keyId: string, cache: { keyId?: string; files: FileCache }, signal?: AbortSignal): Promise<Tree> {
  const files: TreeFile[] = new Array(sources.length), next: FileCache = {}, before = cache.keyId === keyId ? cache.files : {};
  await eachOf(sources, async (source, at) => {
    signal?.throwIfAborted();
    if ('data' in source) { files[at] = await fromBytes(source.path, source.data, content); return; }
    const { size, mtimeMs } = await stat(source.file), known = before[source.path];
    if (size <= INLINE_BYTES) { files[at] = await fromBytes(source.path, await readFile(source.file), content); return; }
    const same = known && known[0] === size && known[1] === mtimeMs && !(await content.missing(known[2])).length;
    const pieces = same ? known[2] : await inPieces(source.file, size, content, signal);
    files[at] = { path: source.path, size, pieces };
    next[source.path] = [size, mtimeMs, pieces];
  });
  cache.keyId = keyId; cache.files = next;
  return { v: 1, files };
}

async function fromBytes(path: string, data: Buffer, content: ContentStore): Promise<TreeFile> {
  if (data.length <= INLINE_BYTES) return { path, size: data.length, data: data.toString('base64') };
  const pieces: string[] = [];
  for (let at = 0; at < data.length; at += PIECE_BYTES) pieces.push(await content.put(data.subarray(at, at + PIECE_BYTES)));
  return { path, size: data.length, pieces };
}

async function inPieces(file: string, size: number, content: ContentStore, signal?: AbortSignal): Promise<string[]> {
  const handle = await open(file, 'r'), pieces: string[] = [];
  try {
    // One buffer for this file, including the EOF probe. Wait for put before reusing its bytes.
    const buffer = Buffer.alloc(Math.min(size, PIECE_BYTES));
    for (let at = 0; ;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, at);
      if (!bytesRead) return pieces;
      pieces.push(await content.put(buffer.subarray(0, bytesRead)));
      at += bytesRead;
    }
  } finally { await handle.close(); }
}

/** One name for all that is in a version: two computers with the same content have the same one. */
export const treeContent = (keys: SyncKeys, tree: Tree): string => contentId(keys, Buffer.from(JSON.stringify(tree.files.map(({ path, size, data, pieces }) => [path, size, data ?? pieces]))));
export const treeBytes = (tree: Tree): number => tree.files.reduce((sum, file) => sum + file.size, 0);

export async function fileOf(tree: Tree, path: string, content: ContentStore): Promise<Buffer | undefined> {
  const file = tree.files.find(item => item.path === path);
  if (!file) return undefined;
  if (file.data !== undefined) return Buffer.from(file.data, 'base64');
  const pieces: Buffer[] = [];
  for (const id of file.pieces ?? []) { const piece = await content.get(id); if (!piece) return undefined; pieces.push(piece); }
  return Buffer.concat(pieces);
}

// ----- settings -----
const FIELDS = Object.keys(PROFILE_FIELDS) as Array<keyof typeof PROFILE_FIELDS>;
/** A proxy that is a program or a pool of one computer: the same address means another way out, or none, on the next. */
export function ownProxy(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (/^\s*pool:/i.test(value)) return true;
  try { const { hostname } = new URL(value.trim()); return hostname === 'localhost' || hostname === '[::1]' || isIP(hostname) === 4 && hostname.startsWith('127.'); } catch { return false; }
}
const staysHere = (name: string, value: unknown) => PROFILE_FIELDS[name as keyof typeof PROFILE_FIELDS].exportable === 'no' || name === 'proxy' && ownProxy(value);

/** A profile's settings as they travel. A proxy login goes along: everything here is sealed, and without it the profile would leave another way. */
export function sharedSettings(options: ProfileOptions, group?: string): SharedSettings {
  const kept = FIELDS.filter(name => options[name] !== undefined);
  const here = kept.filter(name => name === 'proxy' && staysHere(name, options[name]));
  return { options: Object.fromEntries(kept.filter(name => !staysHere(name, options[name])).sort().map(name => [name, options[name]])) as ProfileOptions, ...(group ? { group } : {}), ...(here.length ? { here } : {}) };
}

export type FieldMarks = Record<string, string>;
export const marksOf = (keys: SyncKeys, settings: SharedSettings): FieldMarks =>
  Object.fromEntries([...Object.entries(settings.options), ['group', settings.group]].filter(([, value]) => value !== undefined).map(([name, value]) => [String(name), fingerprint(keys, JSON.stringify(value))]));

/**
 * The settings after a newer version arrives. What names something of this computer stays. A setting changed here since
 * the last version, and not there, stays too and goes out with the next one; otherwise the newer version has its way.
 */
export function mergeSettings(keys: SyncKeys, local: ProfileOptions | undefined, incoming: SharedSettings, base: FieldMarks = {}): ProfileOptions {
  const result: Record<string, unknown> = {}, mark = (value: unknown) => value === undefined ? undefined : fingerprint(keys, JSON.stringify(value));
  for (const name of FIELDS) {
    const mine = local?.[name], theirs = incoming.options[name];
    const keep = local !== undefined && (staysHere(name, mine) || incoming.here?.includes(name) || base[name] !== mark(mine) && base[name] === mark(theirs));
    const value = keep ? mine : theirs;
    if (value !== undefined) result[name] = value;
  }
  return result as ProfileOptions;
}

/** `allowCrossOs` says how the device relates to the computer it is on, so it is worked out on each. */
function withoutHost(text: string): string {
  const { allowCrossOs: _was, ...rest } = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify(rest);
}

/** The device keeps what its sites know. On a computer of another system it is marked so, as every such one is (#97). */
export function personaFor(host: HostOsFamily, text: string): string {
  const persona = JSON.parse(withoutHost(text)) as { os?: string };
  return JSON.stringify(persona.os && personaOsToFamily(persona.os) !== host ? { ...persona, allowCrossOs: true } : persona, null, 2);
}

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
/** Whether a profile's folder has been used: cookies are asked for separately. The one file is there after the first start; with a site in it, its address is. */
export async function hasSiteData(browserDir: string): Promise<boolean> {
  for (const name of SITE_FILES) if (sizeOf(join(browserDir, name)) > 0 && (await readFile(join(browserDir, name))).includes('http')) return true;
  const files = async (folder: string) => (await filesInFolder(join(browserDir, folder))).filter(path => !NOISE.test(path));
  return (await files('IndexedDB')).length > 0 || (await files('Local Storage')).some(path => path.endsWith('.ldb') || path.endsWith('.log') && sizeOf(join(browserDir, 'Local Storage', ...path.split('/'))) > 0);
}
export const showsOf = (profileDir: string): 'persona' | 'host' => { try { return (JSON.parse(readFileSync(join(profileDir, 'persona-mode.json'), 'utf8')) as { mode?: string }).mode === 'host' ? 'host' : 'persona'; } catch { return 'persona'; } };
