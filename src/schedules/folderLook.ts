import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, statSync, type Dirent, type Stats } from 'node:fs';
import { join } from 'node:path';
import { patternOf } from './patterns.js';

/** What lies in a folder that a schedule watches for files (arrivals.ts). It runs beside the thread that answers, because a share that is gone answers after a minute. */

/** A file: its name from the folder on, its size, and when it was written last. */
export type Seen = [name: string, size: number, at: number];
export interface Look {
  /** Which folder this was. Another one under the same name may be the empty place of a drive that is not there. */
  place: string;
  /** Some of it could not be read, so what is missing here may be there. */
  partly?: true;
  digest: string;
  /** Left out where the digest is the one that was known. */
  files?: Seen[];
}

/** So many files that a look at them takes longer than the work they are for. */
export const MOST_FILES = 100_000;
/** What browsers and other programs call a file they have not finished, and what no person has put there. */
const ENDINGS = String.raw`\.(?:crdownload|part|partial|download|opdownload|filepart|aria2|tmp|temp)`, UNFINISHED = new RegExp(`${ENDINGS}$`, 'i'), NOBODYS = /^(?:~\$|(?:thumbs\.db|desktop\.ini)$)/i;

/** `known`: the digest of an earlier look, after which nothing was left to do. */
export function lookInto(folder: string, pattern?: string, known?: string): Look {
  const { dev, ino } = statSync(folder, { bigint: true }), { deep, fits } = patternOf(pattern), files: Seen[] = [];
  // Who names such an ending wants these files.
  const unfinished = (name: string) => UNFINISHED.test(name) && !new RegExp(`${ENDINGS}\\b`, 'i').test(pattern ?? '');
  let partly = false;
  const read = (below: string) => {
    let entries: Dirent[];
    // The folder itself has to answer. One below it may be closed to this person.
    try { entries = readdirSync(join(folder, below), { withFileTypes: true }); } catch (error) { if (!below) throw error; partly = true; return; }
    const open = new Set(entries.filter(({ name }) => unfinished(name)).map(({ name }) => name.replace(UNFINISHED, '')));
    for (const entry of entries) {
      const { name } = entry, path = below + name;
      // Links to folders are left alone: they can lead back up.
      if (entry.isDirectory()) { if (deep && !name.startsWith('.')) read(`${path}/`); continue; }
      if (!fits(name, below !== '') || NOBODYS.test(name) || unfinished(name) || open.has(name)) continue;
      let info: Stats | undefined;
      try { info = statSync(join(folder, path), { throwIfNoEntry: false }); } catch { partly = true; }
      if (!info?.isFile()) continue;
      if (files.push([path, info.size, info.mtimeMs]) > MOST_FILES) throw Object.assign(new Error(`There are more than ${MOST_FILES} files.`), { code: 'TOO_MANY_FILES' });
    }
  };
  read('');
  files.sort(([a], [b]) => a < b ? -1 : 1);
  const place = `${dev}:${ino}`, digest = createHash('sha1').update(JSON.stringify([place, partly, files])).digest('hex');
  return { place, ...(partly ? { partly } : {}), digest, ...(digest === known ? {} : { files }) };
}

/** Those that another program still has for itself, or that are gone again. Windows shows a file that is being copied with its full size from the beginning. */
export function notReady(folder: string, names: string[]): string[] {
  return names.filter(name => {
    try { closeSync(openSync(join(folder, name), 'r')); return false; } catch (error) { return ['EBUSY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? ''); }
  });
}
