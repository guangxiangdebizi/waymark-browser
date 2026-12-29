import { readFile } from 'node:fs/promises';
import { atomicWriteFile } from '../atomicWrite.js';
import { looksSealed } from '../secrets/SecretCipher.js';
import type { SecretStore } from '../secrets/SecretStore.js';

/** Electron's safeStorage, as LoginVault used it on its own up to 0.29. */
export interface Cipher {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  getSelectedStorageBackend?(): string;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

/** Where the vault's one file goes and how it is sealed. Every method rejects rather than touch an unprotected copy. */
export interface VaultStorage {
  /** Rejects when nothing could be sealed or opened now. */
  ready(): Promise<void>;
  read(file: string): Promise<{ text: string; reseal: boolean } | undefined>;
  /** False, and nothing written, when `current` says that the file is another one by now. No other process of Waymark writes between the two. */
  write(file: string, text: string, current: () => boolean): Promise<boolean>;
}

async function readOptional(file: string): Promise<Buffer | undefined> {
  try { return await readFile(file); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export function cipherStorage(cipher: Cipher): VaultStorage {
  return {
    async ready() {
      if (!await cipher.isAsyncEncryptionAvailable()) throw new Error('unavailable');
      const backend = cipher.getSelectedStorageBackend?.();
      if (backend === 'basic_text' || (process.platform === 'linux' && (!backend || backend === 'unknown'))) throw new Error('unavailable');
    },
    async read(file) {
      const bytes = await readOptional(file);
      if (bytes === undefined) return undefined;
      if (!bytes.length) throw new Error('empty');
      const { result, shouldReEncrypt } = await cipher.decryptStringAsync(bytes);
      return { text: result, reseal: shouldReEncrypt };
    },
    async write(file, text, current) {
      const bytes = await cipher.encryptStringAsync(text);
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('unavailable');
      if (!current()) return false;
      await atomicWriteFile(file, bytes, { mode: 0o600 });
      return true;
    }
  };
}

/** The shared secret store (#113). A file that safeStorage sealed before is still opened, and sealed again by the store. */
export function sealedStorage(store: SecretStore, before?: Cipher): VaultStorage {
  const old = before && cipherStorage(before);
  return {
    async ready() { if (!store.usable(true)) throw new Error('unavailable'); },
    async read(file) {
      const bytes = await readOptional(file);
      if (bytes === undefined) return undefined;
      // Read again by the store, together with its key: a rotation may have come in between.
      if (looksSealed(bytes.toString('latin1'))) return { text: store.read(file, 'login-vault')!, reseal: false };
      if (!old) throw new Error('unavailable');
      await old.ready();
      const value = await old.read(file);
      return value && { ...value, reseal: true };
    },
    async write(file, text, current) {
      return store.exclusive(() => {
        if (!current()) return false;
        store.write(file, 'login-vault', text);
        return true;
      });
    }
  };
}
