import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { domainMatches } from '../Cookies.js';
import { readDomStorage } from './browserDatabases.js';
import { readLevelDb } from './leveldb.js';
import type { StorageItems } from './storageTransfer.js';

/**
 * Local Storage and Session Storage of the named sites, from a copy of a profile (sourceFiles.ts). A browser has them in
 * a LevelDB folder or, newer ones, in a SQLite file. What a site stored while it was embedded in another one is marked
 * with "^" and stays out: only the two together could use it.
 */
const originOf = (storageKey: string): string | undefined => {
  if (storageKey.includes('^')) return undefined;
  try { const { protocol, origin } = new URL(storageKey); return /^https?:$/.test(protocol) ? origin : undefined; } catch { return undefined; }
};
export const wantedOrigin = (domains: readonly string[]) => (storageKey: string): boolean => {
  const origin = originOf(storageKey);
  return origin !== undefined && domainMatches(new URL(origin).hostname, [...domains]);
};

/** Local Storage says with its first byte how a text is written: 0 for UTF-16, 1 for Latin-1. */
const localText = (data: Buffer): string => data[0] === 0 ? data.subarray(1).toString('utf16le') : data.subarray(1).toString('latin1');
const isFile = (path: string) => (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0;

export function readLocalStorage(copy: string, domains: readonly string[]): StorageItems[] {
  const wanted = wantedOrigin(domains), single = join(copy, 'LocalStorage'), folder = join(copy, 'Local Storage', 'leveldb');
  if (isFile(single)) return readDomStorage(single, wanted).map(({ storageKey, entries }) => ({ origin: originOf(storageKey)!, items: entries.map(([key, value]) => [localText(key), localText(value)] as [string, string]) })).filter(({ items }) => items.length);
  if (!existsSync(join(folder, 'CURRENT'))) return [];
  const found = new Map<string, StorageItems>();
  for (const [key, value] of readLevelDb(folder, key => key.startsWith('_') && key.includes('\0'))) {
    const end = key.indexOf('\0'), storageKey = key.slice(1, end);
    if (!wanted(storageKey)) continue;
    const origin = originOf(storageKey)!, site = found.get(origin) ?? { origin, items: [] };
    found.set(origin, site);
    site.items.push([localText(Buffer.from(key.slice(end + 1), 'latin1')), localText(value)]);
  }
  return [...found.values()];
}

/** Session Storage belongs to a tab. Of several tabs of one site the last that was opened counts. */
export function readSessionStorage(copy: string, domains: readonly string[]): StorageItems[] {
  const wanted = wantedOrigin(domains), single = join(copy, 'SessionStorage'), folder = join(copy, 'Session Storage');
  const newest = new Map<string, { map: number; items: Array<[string, string]> }>();
  const add = (storageKey: string, map: number, items: Array<[string, string]>) => { const origin = originOf(storageKey)!, known = newest.get(origin); if (items.length && (!known || map > known.map)) newest.set(origin, { map, items }); };
  const item = (key: Buffer, value: Buffer): [string, string] => [key.toString('utf8'), value.toString('utf16le')];
  if (isFile(single)) for (const { storageKey, map, entries } of readDomStorage(single, wanted)) add(storageKey, map, entries.map(([key, value]) => item(key, value)));
  else if (existsSync(join(folder, 'CURRENT'))) {
    const all = readLevelDb(folder, key => /^(?:namespace|map)-/.test(key));
    for (const [key, value] of all) {
      // namespace-<36 characters that name the tab>-<site>
      const storageKey = key.startsWith('namespace-') ? key.slice(47) : '', map = value.toString('latin1');
      if (!wanted(storageKey) || !/^\d+$/.test(map)) continue;
      const start = `map-${map}-`;
      add(storageKey, Number(map), [...all].filter(([name]) => name.startsWith(start)).map(([name, text]) => item(Buffer.from(name.slice(start.length), 'latin1'), text)));
    }
  }
  return [...newest].map(([origin, { items }]) => ({ origin, items }));
}
