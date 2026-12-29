import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { WaymarkError } from '../../errors.js';
import { atomicWriteFileSync } from '../atomicWrite.js';
import { acquireUserDataLock } from '../userDataLock.js';
import { keyBackends, type KeyBackend, type KeyBackendName } from './keyBackends.js';
import { KEY_BYTES, keyId, looksSealed, newKey, seal, sealedBy, unavailable, unseal, type SecretKind } from './SecretCipher.js';

export interface KeyEntry { backend: KeyBackendName; createdAt: string; wrapped?: string }
/** What is known about the keys, never a key itself: which one is in use and every file sealed with one of them. */
export interface KeyRing {
  version: 1;
  active?: string;
  /** A rotation has made this key and not finished (KeyRotation.ts). */
  pending?: string;
  keys: Record<string, KeyEntry>;
  /** Relative to the data folder where possible, so that the folder may move. */
  files: Record<string, SecretKind>;
}

export interface SecretStoreOptions {
  backends?: KeyBackend[];
  /** WAYMARK_KEY_BACKEND. */
  preferred?: () => string | undefined;
  /** Sealed files found on disk, whatever the key ring says (artifacts.ts). */
  sealedFiles?: () => Array<{ path: string; kind: SecretKind }>;
  lockWaitMs?: number;
}

export interface SecretsHealth {
  /** `unused`: there was nothing to seal yet. */
  state: 'ready' | 'unused' | 'unavailable';
  backend?: KeyBackendName;
  keyId?: string;
  /** The key is a plain file (WAYMARK_KEY_BACKEND=file). */
  weak?: true;
  sealedFiles: number;
  error?: string;
  /** Settings files that still hold a password or subscription in plain text. */
  plaintext?: string[];
}

const RETRY_MS = 300_000;
/** What helps somebody whose computer keeps no key now (#337): the way out, and the one for a computer that nobody signs in to. */
const WAYS_OUT = `${process.platform === 'win32' ? 'Sign in to Windows on this computer' : 'Unlock the keyring of this computer'} and restart Waymark. Where nobody signs in, set WAYMARK_KEY_BACKEND=file: the key is then a file that only your user can read.`;
const pause = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const text = (error: unknown) => error instanceof Error ? error.message : String(error);

export function readOptional(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/**
 * The one place that seals and opens stored secrets (#113). Everything is synchronous: settings are read before
 * anything else runs, and no write can be left half way between two keys while a rotation goes on. A lock file orders
 * the processes that share a data folder.
 */
export class SecretStore {
  readonly root: string;
  readonly ringFile: string;
  sealedFiles: NonNullable<SecretStoreOptions['sealedFiles']>;
  plaintext: string[] = [];
  private readonly backends: KeyBackend[];
  private readonly keys = new Map<string, Buffer>();
  private cached?: { ring: KeyRing; stamp: string };
  private problem?: string;
  private depth = 0;
  private paused?: { wanted?: string; until: number; reason: string };
  private asked?: { at: number; usable: boolean };
  /** By key id: a key store that did not give the key, and until when it is left alone. */
  private readonly shut = new Map<string, { until: number; reason: string }>();

  constructor(root: string, private readonly options: SecretStoreOptions = {}) {
    this.root = resolve(root);
    this.ringFile = join(this.root, 'keyring.json');
    this.backends = options.backends ?? keyBackends(this.root);
    this.sealedFiles = options.sealedFiles ?? (() => []);
  }

  /** Runs `work` while no other process changes keys or sealed files. */
  exclusive<T>(work: () => T): T {
    if (this.depth) return this.nested(work);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + (this.options.lockWaitMs ?? 30_000);
    for (;;) {
      let lock: ReturnType<typeof acquireUserDataLock>;
      try { lock = acquireUserDataLock(this.root); }
      catch (error) {
        if (!(error instanceof WaymarkError) || error.data.staleLock || Date.now() >= deadline) throw unavailable(`The secret store ${this.root} is locked: ${text(error)}`);
        pause(25);
        continue;
      }
      try { return this.nested(work); } finally { lock.release(); }
    }
  }

  private nested<T>(work: () => T): T {
    this.depth++;
    try { return work(); } finally { this.depth--; }
  }

  ring(): KeyRing {
    let stamp = '';
    try { const { mtimeMs, size, ino } = statSync(this.ringFile); stamp = `${mtimeMs}:${size}:${ino}`; } catch { /* no key ring yet */ }
    if (this.cached?.stamp === stamp) return this.cached.ring;
    const ring = this.parse(readOptional(this.ringFile));
    this.cached = { ring, stamp };
    return ring;
  }

  private parse(content: string | undefined): KeyRing {
    if (content === undefined) return { version: 1, keys: {}, files: {} };
    try {
      const ring = JSON.parse(content) as KeyRing;
      if (ring.version === 1 && ring.keys && ring.files && (!ring.active || ring.keys[ring.active])) return ring;
    } catch { /* reported below */ }
    throw unavailable(`The key ring ${this.ringFile} cannot be read. Restore it from a backup; Waymark does not replace it.`);
  }

  saveRing(ring: KeyRing): void {
    this.cached = undefined;
    atomicWriteFileSync(this.ringFile, `${JSON.stringify(ring, null, 2)}\n`, { mode: 0o600 });
  }

  backend(name: KeyBackendName): KeyBackend {
    const found = this.backends.find(item => item.name === name);
    if (!found) throw unavailable(`The key store "${name}" is not available in this version.`);
    return found;
  }

  /**
   * The key with this id, checked against the id. A key that is gone is never replaced by a new one. A key store that did
   * not give it is left alone for a while: asking blocks, a locked one asks the person, and cookies are kept all the
   * time. `now`: somebody waits for the key and may have opened the key store meanwhile.
   */
  key(id: string, now = false): Buffer {
    const known = this.keys.get(id);
    if (known) return known;
    const entry = this.ring().keys[id], shut = this.shut.get(id);
    if (!entry) throw this.fail(`The key ${id} is not in the key ring ${this.ringFile}.`);
    if (shut && !now && performance.now() < shut.until) throw this.fail(shut.reason);
    const key = this.load(id, entry);
    if (typeof key === 'string') {
      // Reading a key file blocks nobody.
      if (entry.backend !== 'file') this.shut.set(id, { until: performance.now() + RETRY_MS, reason: key });
      throw this.fail(key);
    }
    this.shut.delete(id);
    this.problem = undefined;
    this.keys.set(id, key);
    return key;
  }

  /** The key with this id as another list of keys names it: that of a backup, made before the list here was lost or its key was changed. */
  keyFrom(id: string, entry: KeyEntry | undefined): Buffer {
    const key = entry && /^[0-9a-f]{16}$/.test(id) ? this.load(id, entry) : `The key ${id} is in no list of keys.`;
    if (typeof key === 'string') throw unavailable(key);
    return key;
  }

  /** The key, or why its key store did not give it. */
  private load(id: string, { backend, wrapped }: KeyEntry): Buffer | string {
    let key: Buffer | undefined;
    try { key = this.backend(backend).load(id, wrapped); }
    catch (error) { return `The key store ${backend} did not give the key: ${text(error)}`; }
    if (!key) return `The key ${id} is missing from ${backend}.`;
    return key.length === KEY_BYTES && keyId(key) === id ? key : `The key store ${backend} gave another key than ${id}.`;
  }

  private fail(reason: string): WaymarkError {
    this.problem = reason;
    return unavailable(`${reason} Stored passwords stay as they are and cannot be used. See docs/secret-store.md.`);
  }

  /** There is no key yet, and none could be made: what somebody wanted to store is not stored, and nothing else is wrong (#337). */
  private notMade(reason: string): WaymarkError {
    this.problem = reason;
    return unavailable(`${reason} Nothing was saved. ${WAYS_OUT} See docs/secret-store.md.`, { reason: 'KEY_NOT_KEPT' });
  }

  forgetKey(id: string): void { this.keys.delete(id); }

  /** Forget that the last attempt to make or open a key failed: a start and a rotation always ask the key stores again. */
  retry(): void { this.paused = undefined; this.asked = undefined; this.shut.clear(); }

  /**
   * Makes a key and has the key store keep it. Nothing remains of it when that, or reading it back, fails. Asking the
   * key stores blocks, and cookies change all the time, so after a failure they are left alone for a while.
   */
  createKey(): { id: string; entry: KeyEntry } {
    const wanted = this.wanted();
    if (this.paused && this.paused.wanted === wanted && performance.now() < this.paused.until) throw this.notMade(this.paused.reason);
    try { return this.askForKey(); }
    catch (error) {
      this.paused = { wanted, until: performance.now() + RETRY_MS, reason: this.problem ?? text(error) };
      throw error;
    }
  }

  private wanted(): string | undefined { return (this.options.preferred ?? (() => process.env.WAYMARK_KEY_BACKEND))() || undefined; }

  private askForKey(): { id: string; entry: KeyEntry } {
    const backend = this.chooseBackend();
    const key = newKey();
    const id = keyId(key);
    try {
      const wrapped = backend.store(id, key);
      if (!backend.load(id, wrapped)?.equals(key)) throw new Error('the key could not be read back');
      this.keys.set(id, key);
      this.problem = undefined;
      return { id, entry: { backend: backend.name, createdAt: new Date().toISOString(), ...(wrapped ? { wrapped } : {}) } };
    } catch (error) {
      try { backend.remove(id); } catch { /* it was not kept */ }
      throw this.notMade(`The key store ${backend.name} did not keep a new key: ${text(error)}`.replace(/[^.。]$/, '$&.'));
    }
  }

  private chooseBackend(): KeyBackend {
    const wanted = this.wanted();
    if (wanted && !this.backends.some(item => item.name === wanted)) {
      throw this.fail(`WAYMARK_KEY_BACKEND=${wanted} is unknown. Use ${this.backends.map(item => item.name).join(', ')}.`);
    }
    const reasons: string[] = [];
    for (const backend of this.backends) {
      if (wanted ? backend.name !== wanted : backend.weak) continue;
      const reason = backend.unusable();
      if (!reason) return backend;
      reasons.push(`${backend.name}: ${reason}`);
    }
    throw this.notMade(`This computer has no usable key store (${reasons.join('; ')}).`);
  }

  /** The key new secrets are sealed with, made on first use. */
  private activeKey(): Buffer {
    const ring = this.ring();
    if (ring.active) return this.key(ring.active);
    const orphans = this.sealedFiles();
    if (orphans.length) throw this.fail(`${orphans[0].path} is sealed, but the key ring ${this.ringFile} is missing.`);
    const { id, entry } = this.createKey();
    try { this.saveRing({ ...ring, active: id, keys: { ...ring.keys, [id]: entry } }); }
    catch (error) {
      this.forgetKey(id);
      try { this.backend(entry.backend).remove(id); } catch { /* unused either way */ }
      throw error;
    }
    return this.key(id);
  }

  /** Whether a secret could be stored now. While there is no key, asks the key stores once a minute at most. `now`: as for `key`. */
  usable(now = false): boolean {
    let usable = true;
    try {
      const { active } = this.ring();
      if (active) this.key(active, now);
      else if (this.asked && Date.now() - this.asked.at < 60_000) return this.asked.usable;
      else this.chooseBackend();
    } catch { usable = false; }
    this.asked = { at: Date.now(), usable };
    return usable;
  }

  /** The content of a sealed file; undefined when there is none. */
  read(path: string, kind: SecretKind): string | undefined {
    for (let attempt = 0; ; attempt++) {
      const content = readOptional(path);
      if (content === undefined) return undefined;
      const id = sealedBy(content);
      if (!id) throw unavailable(`${path} is not a file sealed by Waymark, or it is damaged.`);
      // Another process may have rotated the keys between the two reads.
      if (!this.keys.has(id) && !this.ring().keys[id] && attempt < 2) continue;
      return unseal(this.key(id), kind, content);
    }
  }

  /** Seals `value` into `path`. A file sealed with a key that is not here is left alone: it may still be recovered. */
  write(path: string, kind: SecretKind, value: string): void {
    this.exclusive(() => {
      const previous = readOptional(path);
      const id = previous === undefined ? undefined : sealedBy(previous);
      if (id && !this.ring().keys[id]) throw this.fail(`${path} is sealed with the key ${id}, which is missing. It was not overwritten.`);
      const key = this.activeKey();
      const ring = this.ring();
      const name = this.nameOf(path);
      // Listed first: a file that a rotation does not know would be lost with its key.
      if (ring.files[name] !== kind) this.saveRing({ ...ring, files: { ...ring.files, [name]: kind } });
      atomicWriteFileSync(path, `${seal(key, kind, value)}\n`, { mode: 0o600 });
      this.problem = undefined;
    });
  }

  remove(path: string): void {
    this.exclusive(() => {
      rmSync(path, { force: true });
      const ring = this.ring();
      const { [this.nameOf(path)]: known, ...files } = ring.files;
      if (known) this.saveRing({ ...ring, files });
    });
  }

  nameOf(path: string): string {
    const name = relative(dirname(this.root), resolve(path));
    return name.startsWith('..') ? resolve(path) : name.replaceAll('\\', '/');
  }

  pathOf(name: string): string { return resolve(dirname(this.root), name); }

  /** What the rest of Waymark knows from the last use; asks no key store. */
  health(): SecretsHealth {
    let ring: KeyRing | undefined;
    let error = this.problem;
    try { ring = this.ring(); } catch (cause) { error = text(cause); }
    const entry = ring?.active ? ring.keys[ring.active] : undefined;
    return {
      state: error ? 'unavailable' : entry ? 'ready' : 'unused',
      ...(entry ? { backend: entry.backend, keyId: ring!.active, ...(entry.backend === 'file' ? { weak: true as const } : {}) } : {}),
      sealedFiles: Object.keys(ring?.files ?? {}).length,
      ...(error ? { error } : {}),
      ...(this.plaintext.length ? { plaintext: this.plaintext } : {})
    };
  }
}

export const isSealedFile = (path: string): boolean => { try { return looksSealed(readFileSync(path, 'utf8')); } catch { return false; } };
