import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KeyBackend } from '../../src/core/secrets/keyBackends.js';
import { SecretStore } from '../../src/core/secrets/SecretStore.js';

/** Stands in for the operating system's key store. It is a folder outside the data folder, so it outlives a process. */
export function fakeKeyStore(dir: string): KeyBackend & { ids(): string[]; refuse?: string } {
  mkdirSync(dir, { recursive: true });
  return {
    name: 'os-libsecret',
    unusable: () => undefined,
    store(id, key) { if (this.refuse) throw new Error(this.refuse); writeFileSync(join(dir, id), key); return undefined; },
    load: id => existsSync(join(dir, id)) ? readFileSync(join(dir, id)) : undefined,
    remove: id => rmSync(join(dir, id), { force: true }),
    ids: () => readdirSync(dir)
  };
}

export function fakeSecretStore(root: string, keys: string) {
  const backend = fakeKeyStore(keys);
  return { backend, store: new SecretStore(join(root, 'secrets'), { backends: [backend], preferred: () => undefined, lockWaitMs: 5000 }) };
}

/** Every file below `dir` that contains one of `needles`: what somebody finds who reads the disk. */
export function filesWith(dir: string, needles: string[]): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(name => join(dir, name)).filter(path => {
    if (!statSync(path).isFile()) return false;
    // Compiled shaders. An open browser on a computer with a graphics card holds them, and nobody else can read them.
    if (/[\\/]GPUPersistentCache[\\/]/.test(path)) return false;
    const content = readFileSync(path);
    return needles.some(needle => content.includes(needle));
  });
}
