import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFile } from '../../core/atomicWrite.js';
import type { PlaceSettings, SyncStorage, SyncStorageProvider } from '../../core/syncPorts.js';
import { refusal } from '../../errors.js';
import { offline } from './offline.js';

/**
 * A folder that something else brings to the other computers: OneDrive, Syncthing, an SMB share, a USB stick (#123).
 *
 * Such a folder has no operation that two computers can do atomically: each writes into its own copy, and the copies
 * meet later, in any order. So this storage offers no `replace`, and src/sync never writes one name from two computers.
 * A file appears under its name only once it is whole here; on its way to the other computer it may still arrive late,
 * partly, or twice under two names, which is why everything read is checked against its seal.
 */
export class LocalFolderStorage implements SyncStorage {
  readonly where: string;
  constructor(private readonly folder: string) { this.where = folder; }

  /** The folder itself must be there: a stick that is not plugged in must not look like an empty one. */
  private async present(): Promise<void> {
    try { if ((await stat(this.folder)).isDirectory()) return; } catch (error) { throw offline(this.where, reason(error)); }
    throw offline(this.where, 'it is not a folder');
  }

  private path(key: string): string { return join(this.folder, ROOT, ...key.split('/')); }

  async read(key: string) {
    try { return { data: await free(() => readFile(this.path(key))) }; }
    catch (error) {
      if (!missing(error)) throw offline(this.where, reason(error));
      await this.present();
      return undefined;
    }
  }

  async list(folder: string): Promise<string[]> {
    try { return (await free(() => readdir(this.path(folder), { withFileTypes: true }))).filter(entry => !entry.name.startsWith('.')).map(entry => entry.name); }
    catch (error) {
      if (!missing(error)) throw offline(this.where, reason(error));
      await this.present();
      return [];
    }
  }

  async create(key: string, data: Buffer): Promise<{ tag?: string } | false> {
    await this.present();
    const path = this.path(key);
    try {
      if (await stat(path).then(found => found.size === data.length, () => false)) return false;
      await mkdir(dirname(path), { recursive: true });
      await free(() => atomicWriteFile(path, data, { mode: 0o600 }));
      return {};
    } catch (error) { throw offline(this.where, reason(error)); }
  }

  async remove(key: string): Promise<void> {
    try { await free(() => rm(this.path(key), { force: true })); } catch (error) { throw offline(this.where, reason(error)); }
  }
}

/** Everything of Waymark is in one folder inside the one the person chose, so the rest of it stays theirs. */
export const ROOT = 'waymark-sync';
const BUSY = ['EPERM', 'EACCES', 'EBUSY'], BUSY_MS = 2000;
/**
 * Windows answers "not permitted" for a file that is being deleted by the other computer, or that OneDrive or a virus
 * scanner has open. A moment later it is gone or free; only what stays that way is a storage that cannot be used.
 */
async function free<T>(work: () => Promise<T>): Promise<T> {
  for (const until = Date.now() + BUSY_MS; ; await sleep(20)) {
    try { return await work(); }
    catch (error) { if (!BUSY.includes((error as NodeJS.ErrnoException).code ?? '') || Date.now() > until) throw error; }
  }
}
const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
const reason = (error: unknown) => missing(error) ? 'the folder is not there' : error instanceof Error ? error.message : String(error);

function openStorage(settings: PlaceSettings): SyncStorage {
  const folder = settings.folder?.trim();
  if (!folder || !isAbsolute(folder)) throw refusal('sync-folder', 'Give the full path of the folder to keep the profile in, for example C:\\Users\\me\\OneDrive or /home/me/Sync. Nothing was changed.');
  return new LocalFolderStorage(resolve(folder));
}

export const localFolderProvider: SyncStorageProvider = {
  manifest: { id: 'sync.storage.folder', version: '1.0.0', kind: 'storage', runtime: 'node', dataEgress: 'remote', description: 'Keeps synced profiles, sealed, in a folder: OneDrive, Syncthing, a network share, a USB stick' },
  invoke: async input => openStorage(input.settings),
  open: openStorage
};
