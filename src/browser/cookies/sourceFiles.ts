import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, writeSync, type Stats } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTree } from '../../core/files.js';
import { inThread } from '../../core/thread.js';

/**
 * Copies of what another browser's profile holds (#87). Everything is read from a copy in a folder of our own, so the
 * source is never opened by a database and never changes. Only what READABLE names is copied: not the passwords (Login
 * Data), the keys (Local State), the preferences or the data of extensions.
 */
export const READABLE = {
  local: ['LocalStorage', 'LocalStorage-wal', 'LocalStorage-journal', 'Local Storage/leveldb'],
  session: ['SessionStorage', 'SessionStorage-wal', 'SessionStorage-journal', 'Session Storage'],
  databases: ['IndexedDB'],
  bookmarks: ['Bookmarks'],
  history: ['History', 'History-wal', 'History-journal']
} as const;

/** Files that LevelDB keeps for itself. A copy without its lock can be opened by anybody. */
const OWN_USE = /^(?:LOCK|LOG|LOG\.old)$/;
const PREFIX = 'waymark-import-';

/** A folder for one import. What a Waymark that was killed left behind goes at the next one: it holds what sites stored. */
export async function scratchFolder(root = tmpdir()): Promise<{ folder: string; drop(): Promise<void> }> {
  const left = (await readdir(root)).filter(name => { const pid = Number(/^waymark-import-(\d+)-/.exec(name)?.[1]); return pid && pid !== process.pid && !alive(pid); });
  await removeTree(left.map(name => join(root, name)));
  const folder = mkdtempSync(join(root, `${PREFIX}${process.pid}-`));
  return { folder, drop: () => removeTree(folder, { maxRetries: 10, retryDelay: 100 }) };
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

const look = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });
export class NotCopied extends Error { constructor(message: string) { super(message); this.name = 'NotCopied'; } }

/** Everything below `profile` on the way to `path` has to be there itself: a link could lead to any file of this computer. */
function unlinked(profile: string, path: string): Stats | undefined {
  let at = profile, found: Stats | undefined;
  for (const part of path.split('/')) {
    at = join(at, part);
    found = look(at);
    if (!found) return undefined;
    if (found.isSymbolicLink()) throw new NotCopied(`${path} is a link to another place, or lies behind one; links are not followed`);
  }
  return found;
}

interface Item { path: string; size: number; mtimeMs: number; ino: number }
function* filesIn(profile: string, path: string): Generator<Item> {
  const found = unlinked(profile, path);
  if (!found) return;
  if (found.isDirectory()) { for (const name of readdirSync(join(profile, path)).sort()) if (!OWN_USE.test(name)) yield* filesIn(profile, `${path}/${name}`); return; }
  if (!found.isFile()) throw new NotCopied(`${path} is neither a file nor a folder`);
  yield { path, size: found.size, mtimeMs: found.mtimeMs, ino: found.ino };
}

function copyFile(from: string, to: string, expected: Item): void {
  mkdirSync(dirname(to), { recursive: true });
  // The file that was looked at, not one that took its place since.
  const source = openSync(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const now = fstatSync(source);
    if (!now.isFile() || now.ino !== expected.ino) throw new NotCopied(`${expected.path} was replaced while it was read`);
    const target = openSync(to, 'w', 0o600), part = Buffer.alloc(1 << 20);
    try { for (let read; (read = readSync(source, part, 0, part.length, null)) > 0;) writeSync(target, part, 0, read); } finally { closeSync(target); }
  } finally { closeSync(source); }
}

const busy = (error: unknown) => ['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException)?.code ?? '');
const TRIES = 4;

/**
 * Copies files and folders of a profile, as they are at one moment: when the browser wrote to one of them meanwhile, all
 * are copied again. What is not there is left out. Returns the bytes copied.
 */
export function copyOut(profile: string, paths: readonly string[], to: string): number {
  if (!statSync(profile, { throwIfNoEntry: false })?.isDirectory()) throw new NotCopied('the profile is not there any more');
  for (let attempt = 1; ; attempt++) {
    const items = paths.flatMap(path => [...filesIn(profile, path)]), state = JSON.stringify(items);
    try {
      for (const path of paths) rmSync(join(to, path), { recursive: true, force: true });
      for (const item of items) copyFile(join(profile, item.path), join(to, item.path), item);
      if (JSON.stringify(paths.flatMap(path => [...filesIn(profile, path)])) === state) return items.reduce((sum, { size }) => sum + size, 0);
    } catch (error) {
      if (busy(error)) throw new NotCopied('its browser runs and holds the files; close it and import again');
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (attempt === TRIES) throw new NotCopied('its browser is writing to the files; close it and import again');
  }
}

/** copyOut() while others are served: what sites stored can be some GB (#262). */
export const copyOutAside = (profile: string, paths: readonly string[], to: string): Promise<number> => inThread<typeof copyOut>(import.meta.url, 'copyOut', profile, [...paths], to);
