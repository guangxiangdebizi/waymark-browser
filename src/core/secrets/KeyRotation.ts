import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../atomicWrite.js';
import { seal, sealedBy, unavailable, unseal, type SecretKind } from './SecretCipher.js';
import { readOptional, type SecretStore } from './SecretStore.js';

/**
 * Replacing the key that seals Waymark's secrets (#113): copy every sealed file aside, have the key store keep a new
 * key, note it as pending, seal every file again, make the new key the active one, and only then drop the old key.
 * A crash anywhere is finished at the next start (recoverInterruptedRotation); a failure is taken back at once.
 */
export type RotationStep = 'backup' | 'pending' | `sealed:${SecretKind}` | 'promoted';
export interface RotationResult {
  keyId?: string;
  files: number;
  /** Files on a disk that is not there now. The old key stays until a later rotation reaches them. */
  unreachable: string[];
  /** Files sealed with a key this key ring never had, such as ones copied from another computer. Left as they are. */
  foreign: string[];
}
interface Item { path: string; kind: SecretKind }
interface Survey { items: Item[]; unreachable: string[]; foreign: string[] }

const backupDir = (store: SecretStore) => join(store.root, 'rotation');
const manifestFile = (store: SecretStore) => join(backupDir(store), 'manifest.json');

/** Every sealed file: the ones the key ring lists, and the ones found where Waymark keeps them. */
function survey(store: SecretStore): Survey {
  const ring = store.ring();
  const all = new Map<string, SecretKind>(Object.entries(ring.files).map(([name, kind]) => [store.pathOf(name), kind]));
  for (const { path, kind } of store.sealedFiles()) all.set(path, kind);
  const result: Survey = { items: [], unreachable: [], foreign: [] };
  for (const [path, kind] of all) {
    const content = readOptional(path);
    const id = content === undefined ? undefined : sealedBy(content);
    if (id && ring.keys[id]) result.items.push({ path, kind });
    else if (content !== undefined) result.foreign.push(path);
    // A deleted profile leaves its parent folder behind; an unplugged disk does not.
    else if (!existsSync(dirname(path)) && !existsSync(dirname(dirname(path)))) result.unreachable.push(path);
  }
  return result;
}

const open = (store: SecretStore, { path, kind }: Item) => {
  const content = readFileSync(path, 'utf8');
  return unseal(store.key(sealedBy(content) ?? ''), kind, content);
};

function backUp(store: SecretStore, items: Item[]): void {
  rmSync(backupDir(store), { recursive: true, force: true });
  mkdirSync(backupDir(store), { recursive: true, mode: 0o700 });
  items.forEach((item, index) => {
    open(store, item); // a file that cannot be opened now must not be found out half way
    atomicWriteFileSync(join(backupDir(store), String(index)), readFileSync(item.path), { mode: 0o600 });
  });
  atomicWriteFileSync(manifestFile(store), JSON.stringify(items.map(({ path }) => path)), { mode: 0o600 });
}

/** Seal every file with the pending key, check each one, and make that key the active one. Safe to run again. */
function finish(store: SecretStore, id: string, { items }: Survey, step: (name: RotationStep) => void): void {
  const key = store.key(id);
  for (const item of items) {
    if (sealedBy(readFileSync(item.path, 'utf8')) === id) continue;
    const value = open(store, item);
    atomicWriteFileSync(item.path, `${seal(key, item.kind, value)}\n`, { mode: 0o600 });
    if (unseal(key, item.kind, readFileSync(item.path, 'utf8')) !== value) throw unavailable(`${item.path} could not be sealed again.`);
    step(`sealed:${item.kind}`);
  }
  const { pending: _done, ...ring } = store.ring();
  store.saveRing({ ...ring, active: id });
  step('promoted');
}

/** Put every file back as it was and drop the pending key. */
function takeBack(store: SecretStore): void {
  const paths = existsSync(manifestFile(store)) ? JSON.parse(readFileSync(manifestFile(store), 'utf8')) as string[] : [];
  const { pending, ...ring } = store.ring();
  paths.forEach((path, index) => {
    const now = readOptional(path);
    if (now !== undefined && sealedBy(now) === pending) atomicWriteFileSync(path, readFileSync(join(backupDir(store), String(index))), { mode: 0o600 });
  });
  const { [pending ?? '']: entry, ...keys } = ring.keys;
  store.saveRing({ ...ring, keys });
  if (pending) store.forgetKey(pending);
  if (pending && entry) { try { store.backend(entry.backend).remove(pending); } catch { /* an unused key is left behind */ } }
}

/** Drop the copies and every key no file needs any more. A file that was out of reach may still need an old one. */
function clean(store: SecretStore): void {
  const { items, unreachable } = survey(store);
  const used = new Set(items.map(({ path }) => sealedBy(readFileSync(path, 'utf8'))));
  rmSync(backupDir(store), { recursive: true, force: true });
  const ring = store.ring();
  const files = Object.fromEntries(Object.entries(ring.files).filter(([name]) => existsSync(store.pathOf(name)) || unreachable.includes(store.pathOf(name))));
  const keys = { ...ring.keys };
  if (!unreachable.length) for (const [id, entry] of Object.entries(keys)) {
    if (id === ring.active || used.has(id)) continue;
    try { store.backend(entry.backend).remove(id); } catch { continue; } // the next start tries again
    store.forgetKey(id);
    delete keys[id];
  }
  if (Object.keys(keys).length !== Object.keys(ring.keys).length || Object.keys(files).length !== Object.keys(ring.files).length) store.saveRing({ ...ring, keys, files });
}

/** Finish, or take back, what a crash interrupted. Runs at every start, before anything is sealed or opened. */
export function recoverInterruptedRotation(store: SecretStore): 'none' | 'finished' | 'taken-back' {
  const { pending, keys, active } = store.ring();
  const leftovers = Object.keys(keys).some(id => id !== active) || existsSync(backupDir(store));
  if (!pending && !leftovers) return 'none';
  return store.exclusive(() => {
    let outcome: 'none' | 'finished' | 'taken-back' = 'none';
    const id = store.ring().pending;
    if (id) {
      const { backend, wrapped } = store.ring().keys[id];
      // Only a key store that answers "there is no such key" takes the rotation back; one that fails stops the start.
      let present: boolean;
      try { present = Boolean(store.backend(backend).load(id, wrapped)); }
      catch (error) { throw unavailable(`A key change was interrupted and ${backend} cannot be asked: ${error instanceof Error ? error.message : String(error)}`); }
      if (present) finish(store, id, survey(store), () => undefined); else takeBack(store);
      outcome = present ? 'finished' : 'taken-back';
    }
    clean(store);
    return outcome;
  });
}

export function rotateKeys(store: SecretStore, step: (name: RotationStep) => void = () => undefined): RotationResult {
  store.retry();
  return store.exclusive(() => {
    recoverInterruptedRotation(store);
    const found = survey(store);
    if (!store.ring().active) return { files: 0, unreachable: found.unreachable, foreign: found.foreign };
    backUp(store, found.items);
    step('backup');
    const { id, entry } = store.createKey();
    try {
      const ring = store.ring();
      store.saveRing({ ...ring, pending: id, keys: { ...ring.keys, [id]: entry } });
      step('pending');
      finish(store, id, found, step);
    } catch (error) {
      if (store.ring().pending === id) takeBack(store);
      else if (store.ring().active !== id) { store.forgetKey(id); try { store.backend(entry.backend).remove(id); } catch { /* unused */ } }
      throw error;
    }
    clean(store);
    return { keyId: id, files: found.items.length, unreachable: found.unreachable, foreign: found.foreign };
  });
}
