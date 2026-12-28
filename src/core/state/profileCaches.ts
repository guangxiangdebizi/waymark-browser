import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { atomicRename } from '../atomicWrite.js';
import list from './profileCaches.json' with { type: 'json' };

/**
 * What a copy of a browser profile leaves out, and what may be deleted to make room: the one list (profileCaches.json)
 * for trimming, the copy an upgrade makes (scripts/upgrade_windows.py), backup and sync, so that they never disagree.
 *
 * - `cache`: the browser makes it again by itself. Only this may be deleted.
 * - `site`: a site's own offline files. A backup or sync leaves them out, as the site fetches them again. They are never
 *   deleted here, and a copy that will be put back in place keeps them.
 * - `lock`: marks of a running browser. A copy that has them would not start; the original needs them.
 *
 * A name counts at any depth; `a/b` is a folder b directly inside a folder a.
 */
export type CacheKind = keyof typeof list;
export const PROFILE_CACHES: Readonly<Record<CacheKind, readonly string[]>> = list;
export const CACHE_KINDS = Object.keys(list) as CacheKind[];

/** Where caches wait to be deleted, out of the way of the next start. */
const OLD = 'waymark-old-caches';
/** What Chromium calls the profiles inside a data folder. */
const BROWSER_PROFILE = /^(?:Default|Profile \d+|Guest Profile|System Profile)$/;

/** Whether a path inside a profile is one of these, or lies in one. Takes either separator. */
export function leftOut(path: string, kinds: readonly CacheKind[] = CACHE_KINDS): boolean {
  const inside = `/${path.replaceAll('\\', '/')}/`;
  return kinds.some(kind => PROFILE_CACHES[kind].some(name => inside.includes(`/${name}/`)));
}

const entries = (folder: string): Promise<Dirent[]> => readdir(folder, { withFileTypes: true }).catch(() => []);

/**
 * The cache folders of one browser's data folder: in it and in the browser's own profiles directly below. Other folders
 * there can be Waymark profiles of their own (`profiles/NAME`, `engine-NAME`) with a browser open, and are not looked
 * into. Links are not followed: what they lead to is not this profile's.
 */
export async function cachesIn(folder: string, below = true): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await entries(folder)) {
    if (!entry.isDirectory()) continue;
    const path = join(folder, entry.name);
    if (leftOut(entry.name, ['cache'])) found.push(path);
    else if (below && BROWSER_PROFILE.test(entry.name)) found.push(...await cachesIn(path, false));
  }
  return found;
}

/** Bytes in a folder. Stops counting once it is over `enough`. */
export async function folderBytes(folder: string, enough = Infinity): Promise<number> {
  let total = 0;
  const open = [folder];
  while (open.length && total <= enough) {
    const at = open.pop()!, files = await entries(at);
    open.push(...files.filter(item => item.isDirectory()).map(item => join(at, item.name)));
    const plain = files.filter(item => item.isFile());
    for (let i = 0; i < plain.length && total <= enough; i += 64) {
      const sizes = await Promise.all(plain.slice(i, i + 64).map(item => lstat(join(at, item.name)).then(info => info.size, () => 0)));
      total += sizes.reduce((sum, size) => sum + size, 0);
    }
  }
  return total;
}

export interface CacheTrim { removed: string[]; /** Resolves when they are deleted; nothing has to wait for it. */ deleted: Promise<void> }

/**
 * Empty the caches of a browser's data folder that no browser has open: each one of more than `maxBytes` (0: all). They are moved
 * aside first, so the profile can start again at once however long deleting takes; what an ended process left there goes
 * next time. A cache that cannot be moved, because something still reads it, stays.
 */
export async function trimCaches(folder: string, maxBytes = 0): Promise<CacheTrim> {
  const removed: string[] = [], old = join(folder, OLD);
  for (const cache of await cachesIn(folder)) {
    if (basename(cache) === OLD || (maxBytes > 0 && await folderBytes(cache, maxBytes) <= maxBytes)) continue;
    await mkdir(old, { recursive: true }).then(() => atomicRename(cache, join(old, randomUUID()))).then(() => { removed.push(cache); }, () => undefined);
  }
  return { removed, deleted: rm(old, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined) };
}
