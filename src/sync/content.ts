import type { SyncStorage } from '../core/syncPorts.js';
import type { Space } from './claims.js';
import { contentId, openObject, sealObject } from './keys.js';
import { contentFolder, contentName, parseContent } from './layout.js';

/** Files go up in pieces of this size: memory stays small, and of a large database that changed in a few places only those go up again. */
export const PIECE_BYTES = 1024 * 1024;
const AT_ONCE = 6;

/** Runs `work` for each item, a few at a time; the first failure stops the rest. */
export async function eachOf<T>(items: readonly T[], work: (item: T, at: number) => Promise<void>, atOnce = AT_ONCE): Promise<void> {
  let next = 0, failed = false;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length && !failed) { const at = next++; try { await work(items[at], at); } catch (error) { failed = true; throw error; } }
  }));
}

type ContentNames = Map<string, string[]>;

/** The sealed pieces of one profile's versions, each kept once under the name of what is in it. */
export class ContentStore {
  private there?: Promise<ContentNames>;
  private readonly uploading = new Map<string, Promise<string>>();
  sent = { pieces: 0, bytes: 0 };

  constructor(private readonly space: Space, private readonly storage: SyncStorage) {}

  /** What the storage has now: content id → the names it has it under. */
  listing(): Promise<ContentNames> {
    // All file workers need the same view, even when the first scan is still under way.
    return this.there ??= this.scan().catch(error => { this.there = undefined; throw error; });
  }

  private async scan(): Promise<ContentNames> {
    const found = new Map<string, string[]>();
    for (const file of await this.storage.list(contentFolder(this.space.tag))) {
      const id = parseContent(file);
      if (!id) continue;
      const names = found.get(id);
      if (names) names.push(file); else found.set(id, [file]);
    }
    return found;
  }

  private key(file: string): string { return `${contentFolder(this.space.tag)}/${file}`; }

  /** The caller may reuse the input buffer as soon as this settles. */
  async put(data: Buffer): Promise<string> {
    const id = contentId(this.space.keys, data), there = await this.listing();
    if (there.has(id)) return id;
    const pending = this.uploading.get(id);
    if (pending) return pending;
    const upload = this.upload(id, data, there).finally(() => this.uploading.delete(id));
    this.uploading.set(id, upload);
    return upload;
  }

  private async upload(id: string, data: Buffer, there: ContentNames): Promise<string> {
    const sealed = await sealObject(this.space.keys, `content ${this.space.tag} ${id}`, data);
    if (await this.storage.create(this.key(contentName(id)), sealed)) { this.sent.pieces++; this.sent.bytes += sealed.length; }
    // A successful create or an existing key both confirm the piece. A failed upload stays retryable.
    there.set(id, [contentName(id)]);
    return id;
  }

  /** A piece, or undefined while it has not arrived whole. A copy that the provider put beside it does as well. */
  async get(id: string): Promise<Buffer | undefined> {
    const tried = new Set<string>();
    const attempt = async (file: string) => {
      if (tried.has(file)) return undefined;
      tried.add(file);
      const found = await this.storage.read(this.key(file));
      return found && await openObject(this.space.keys, `content ${this.space.tag} ${id}`, found.data, PIECE_BYTES);
    };
    const direct = await attempt(contentName(id));
    if (direct) return direct;
    for (const file of (await this.listing()).get(id) ?? []) { const copy = await attempt(file); if (copy) return copy; }
    return undefined;
  }

  /** Of these, the ones the storage does not have. */
  async missing(ids: Iterable<string>): Promise<string[]> { const there = await this.listing(); return [...new Set(ids)].filter(id => !there.has(id)); }

  /** Removes the pieces that `kept` does not name and `loose` does, and tells which others nobody needs. */
  async sweep(kept: ReadonlySet<string>, loose: ReadonlySet<string>): Promise<string[]> {
    const there = await this.listing();
    const unneeded = [...there].filter(([id]) => !kept.has(id)), gone = unneeded.filter(([id]) => loose.has(id));
    await eachOf(gone.flatMap(([, files]) => files), file => this.storage.remove(this.key(file)));
    for (const [id] of gone) there.delete(id);
    return unneeded.filter(([id]) => !loose.has(id)).map(([id]) => id);
  }
}
