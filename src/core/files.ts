import { existsSync, rmSync } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { inThread } from './thread.js';

/** How many files are asked for at once: more would keep whoever else reads a file waiting behind them. */
const AT_ONCE = 32;

/** Does `work` for every item, some at a time; other requests get their turn in between. */
export async function eachInTurn<T>(items: readonly T[], work: (item: T) => Promise<unknown>, atOnce = AT_ONCE): Promise<void> {
  for (let i = 0; i < items.length; i += atOnce) await Promise.all(items.slice(i, i + atOnce).map(work));
}

export interface FileInfo { path: string; bytes: number; modifiedAt: number }

/** The files below a path, without links; an audit folder holds tens of thousands. What cannot be read is left out. */
export async function inventory(path: string): Promise<FileInfo[]> {
  const found: FileInfo[] = [], folders: string[] = [];
  const measure = (paths: string[]) => eachInTurn(paths, async at => {
    const info = await lstat(at).catch(() => undefined);
    if (info?.isFile()) found.push({ path: at, bytes: info.size, modifiedAt: info.mtimeMs });
    else if (info?.isDirectory()) folders.push(at);
  });
  await measure([path]);
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    // Some names at a time: a list of all of them would take this thread long enough to notice.
    let some: string[] = [];
    try {
      for await (const { name } of await opendir(folder, { bufferSize: AT_ONCE })) if (some.push(join(folder, name)) === AT_ONCE) { await measure(some); some = []; }
    } catch { /* gone, or not ours to read: the rest counts */ }
    await measure(some);
  }
  return found;
}

export interface RemoveOptions { maxRetries?: number; retryDelay?: number }
/** For removeTree()'s thread. */
export function removeNow(paths: string[], options: RemoveOptions): void { for (const path of paths) rmSync(path, { ...options, recursive: true, force: true }); }

/** Removes folders and all in them, however much that is, while others are served. */
export async function removeTree(paths: string | string[], options: RemoveOptions = {}): Promise<void> {
  const there = [paths].flat().filter(path => existsSync(path));
  if (there.length) await inThread<typeof removeNow>(import.meta.url, 'removeNow', there, options);
}
