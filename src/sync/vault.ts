import type { SyncStorage } from '../core/syncPorts.js';
import { refusal } from '../errors.js';
import type { Space } from './claims.js';
import { type KeyRecord, keyRecordId, newKeyRecord, openKeyRecord, profileTag, type SyncKeys } from './keys.js';
import { KEY_FOLDER } from './layout.js';

const LOOK_AGAIN_MS = 30_000;

/** One storage opened with its passphrase. Deriving a key takes half a second, so it is done once per process and salt. */
export class Vault {
  private readonly keys = new Map<string, SyncKeys | 'other'>();
  private looked = 0;

  constructor(readonly storage: SyncStorage, private readonly passphrase: string, private readonly now: () => number = Date.now) {}

  private looking?: Promise<void>;
  /** Several profiles may ask at once; each key is worked out once. */
  private look(): Promise<void> { return this.looking ??= this.lookNow().finally(() => { this.looking = undefined; }); }

  private async lookNow(): Promise<void> {
    for (const file of await this.storage.list(KEY_FOLDER)) {
      if (!/\.json$/i.test(file) || this.keys.has(file)) continue;
      const found = await this.storage.read(`${KEY_FOLDER}/${file}`);
      // Still on its way: asked again next time.
      try { if (found) this.keys.set(file, await openKeyRecord(this.passphrase, found.data) ?? 'other'); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    this.looked = this.now();
  }

  /** The keys this passphrase opens; the first one is for writing. None: nobody has set this storage up yet. */
  async open(): Promise<SyncKeys[]> {
    if (!this.own().length || this.now() - this.looked > LOOK_AGAIN_MS) await this.look();
    const own = this.own();
    if (!own.length && [...this.keys.values()].includes('other')) throw refusal('sync-passphrase', `This passphrase does not open what is in ${this.storage.where}. Give the one it was set up with on the other computer. Nothing was changed.`);
    return own;
  }

  private own(): SyncKeys[] {
    const byId = new Map([...this.keys.values()].flatMap(keys => keys === 'other' ? [] : [[keys.id, keys] as const]));
    return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /** Sets the storage up, unless somebody has. Where the storage lets one writer in, there is one key; a folder may get two, and both stay in use. */
  async setUp(protocol: KeyRecord['protocol']): Promise<SyncKeys[]> {
    const there = await this.open();
    if (there.length) return there;
    const { record } = await newKeyRecord(this.passphrase, protocol);
    await this.storage.create(`${KEY_FOLDER}/${protocol === 'swap' ? 'key' : keyRecordId(record)}.json`, Buffer.from(JSON.stringify(record)));
    this.looked = 0;
    return await this.open();
  }

  async spaces(profile: string): Promise<Space[]> { return (await this.open()).map(keys => ({ keys, tag: profileTag(keys, profile) })); }
}
