import { randomBytes } from 'node:crypto';
import type { SyncStorage } from '../../core/syncPorts.js';

/**
 * Whether a storage really refuses a write when something else is there (#123). Some WebDAV servers and S3 look-alikes
 * accept `If-None-Match` and `If-Match` and write all the same, and a lease built on that would let two computers in.
 * So it is tried out once, when a person sets the storage up: four writes that must be refused or taken. Whatever fails
 * the test is used like a folder, without a claim of a lock.
 */
export async function swapsVersions(storage: SyncStorage): Promise<boolean> {
  if (!storage.replace) return false;
  const key = `probe/${randomBytes(8).toString('hex')}`, text = (word: string) => Buffer.from(`waymark ${word}`);
  try {
    const first = await storage.create(key, text('one'));
    if (!first || !first.tag) return false;
    if (await storage.create(key, text('two')) !== false) return false;
    const second = await storage.replace(key, text('three'), first.tag);
    if (!second || !second.tag || second.tag === first.tag) return false;
    if (await storage.replace(key, text('four'), first.tag) !== false) return false;
    const now = await storage.read(key);
    return now?.tag === second.tag && now.data.equals(text('three'));
  } finally { await storage.remove(key).catch(() => undefined); }
}
