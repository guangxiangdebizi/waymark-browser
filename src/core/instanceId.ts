import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';

/**
 * The identity of one instance's data, kept inside browser.userDataDir so it moves with the folder (#131). Anything
 * that used to be keyed by the folder's path (the schedule store) is keyed by this id: moving the data out of a release
 * folder no longer looks like a new, empty instance.
 */
export const INSTANCE_FILE = 'waymark-instance.json';
const ID = /^[a-z0-9-]{8,64}$/;

/** The key used before ids existed: a hash of the folder's absolute path. First starts adopt it, so stores are still found. */
export function pathScope(userDataDir: string): string {
  return createHash('sha256').update(resolve(userDataDir)).digest('hex').slice(0, 24);
}

/** The folder's id; a folder without one gets its path hash, written down so a later move keeps it. */
export function instanceId(userDataDir: string): string {
  const file = join(userDataDir, INSTANCE_FILE);
  try {
    const { id } = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown };
    if (typeof id === 'string' && ID.test(id)) return id;
  } catch { /* no id yet, or unreadable: the path hash is what the store was keyed by */ }
  const id = pathScope(userDataDir);
  try { atomicWriteFileSync(file, JSON.stringify({ version: 1, id }, null, 2)); }
  catch { /* read-only folder: the path hash stays stable as long as the folder does */ }
  return id;
}
