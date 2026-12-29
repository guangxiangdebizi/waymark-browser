import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipWriter } from '../../core/archive/zip.js';
import { atomicRenameSync } from '../../core/atomicWrite.js';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { plaintextSecrets, sealSettingsFile } from '../../core/secrets/settingsSecrets.js';
import { isSealedFile } from '../../core/secrets/SecretStore.js';
import { statePlaces, type StateConfig } from '../../core/state/inventory.js';
import { settingsFiles, type StatePlaces } from '../../core/state/registry.js';
import { refusal } from '../../errors.js';
import { filesOfFolder, RESTORE_LIMITS, sealedPlaces, unitPath, unitsOf, type BackupArea, type Unit } from './archiveSpec.js';
import { machineSignKey, MIN_PASSPHRASE, newKdf, passphraseKeys, sealEntry, signature, type KdfRecord } from './backupCrypto.js';

/**
 * `waymark backup` (#116): what people would miss, without caches, into one ZIP. A backup for this machine keeps sealed
 * files as they are, readable only with this machine's key store. A portable backup opens each sealed file and seals
 * its content again with the passphrase, for another machine or another user. Neither ever holds a key or a password
 * in plain text: a settings file that still has one is sealed first, and the backup is refused if that cannot be done.
 */
export const MANIFEST = 'waymark-backup.manifest';
export const BACKUP_FORMAT = 1;

export interface ManifestEntry { name: string; unit: number; sha256: string; size: number; sealed?: { area: BackupArea; profile?: string; path: string; kind: string } }
export interface Manifest {
  formatVersion: 1; app: string; createdAt: string; mode: 'local' | 'portable';
  kdf?: KdfRecord; keyId?: string; units: Unit[]; entries: ManifestEntry[]; signature?: string;
}
export interface BackupResult { file: string; mode: Manifest['mode']; entries: number; bytes: number; units: number; profiles: string[]; skipped: string[]; signed: boolean }

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const leftOut = (path: string, error: unknown) => { const why = error instanceof Error ? error.message : String(error); return why.startsWith(path) ? why : `${path}: ${why}`; };
const entryName = (unit: Pick<Unit, 'area' | 'profile' | 'path'>, inner?: string) =>
  [unit.area === 'profile' ? `profile/${unit.profile}` : unit.area, unit.path, ...(inner ? [inner] : [])].join('/');

/**
 * A database as one consistent file, also while it is open. One that cannot be read where it lies, because its browser
 * holds it or was killed in the middle of a change, is copied with its journal, and SQLite finishes the copy; what is no
 * database even then is not taken for one.
 */
function snapshot(file: string, scratch: string): Buffer {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const target = join(scratch, 'snapshot'), copy = join(scratch, 'copy');
  const read = (from: string, readOnly: boolean) => {
    const db = new DatabaseSync(from, { readOnly });
    try { db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`); } finally { db.close(); }
    return readFileSync(target);
  };
  try {
    try { return read(file, true); }
    catch {
      rmSync(target, { force: true });
      for (const end of ['', '-journal', '-wal']) if (existsSync(file + end)) copyFileSync(file + end, copy + end);
      return read(copy, false);
    }
  } finally { for (const path of [target, ...['', '-journal', '-wal', '-shm'].map(end => copy + end)]) rmSync(path, { force: true }); }
}

/** No password in plain text may reach the archive: what the settings files still hold is sealed now, as at a start. */
export function sealSettings(config: StateConfig, places = statePlaces(config)): void {
  for (const file of settingsFiles(places)) {
    try { sealSettingsFile(secretsOf(config), file); } catch { /* checked below */ }
    if (plaintextSecrets(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))).length) {
      throw refusal('backup-plaintext', `${file} holds a proxy password or subscription in plain text, and this computer's key store cannot seal it now. Nothing was written. Fix the key store (waymark secrets), or remove the password from the file, then back up again.`);
    }
  }
}

interface Plan { units: Unit[]; sealed: Array<{ place: ReturnType<typeof sealedPlaces>[number]; file: string }>; skipped: string[] }

function plan(places: StatePlaces, portable: boolean): Plan {
  const units = unitsOf(places, { portable });
  const sealed = sealedPlaces(places).map(place => ({ place, file: unitPath(places, place) })).filter(({ file }) => existsSync(file) && isSealedFile(file));
  // Sealed files go as they are for this machine, and opened and sealed again for another.
  if (!portable) for (const { place } of sealed) units.push({ area: place.area, ...(place.profile ? { profile: place.profile } : {}), path: place.path, kind: 'file' });
  return { units, sealed, skipped: [] };
}

export const isSettings = (unit: Unit): boolean => unit.area === 'data' && (unit.settings === true || /^(electron-)?settings\.json$/.test(unit.path));
/** A folder of this machine means nothing on another one (src/core/profileSchema.ts): a profile there uses Waymark's own. */
function withoutLocalFolders(content: Buffer): Buffer {
  const data = JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')) as { profiles?: Record<string, Record<string, unknown>> };
  for (const profile of Object.values(data.profiles ?? {})) delete profile.userDataDir;
  return Buffer.from(JSON.stringify(data, null, 2));
}

/** A folder with all its files. A browser that is open puts its files together into new ones at times: a set from before and after is no database. */
function wholeFolder(path: string, browser: boolean, put: (inner: string, data: Buffer) => void): void {
  const files = filesOfFolder(path, browser);
  for (const inner of files) put(inner, readFileSync(join(path, ...inner.split('/'))));
  if (browser && filesOfFolder(path, browser).join('\n') !== files.join('\n')) throw new Error('it changed while it was copied. Close the browser of this profile and back up again');
}

/** Puts each unit in, whole or not at all: a restore replaces what is there by what the backup has of it. */
function addUnits(zip: ZipWriter, places: StatePlaces, units: Unit[], scratch: string, entries: ManifestEntry[], skipped: string[], portable: boolean): void {
  const put = (name: string, unit: number, data: Buffer) => { zip.add(name, data); entries.push({ name, unit, sha256: sha256(data), size: data.length }); };
  for (const [index, unit] of units.entries()) {
    const path = unitPath(places, unit), known = entries.length;
    const add = () => zip.together(() => {
      if (unit.kind === 'folder') wholeFolder(path, unit.area === 'profile', (inner, data) => put(entryName(unit, inner), index, data));
      else put(entryName(unit), index, unit.kind === 'sqlite' ? snapshot(path, scratch) : portable && isSettings(unit) ? withoutLocalFolders(readFileSync(path)) : readFileSync(path));
    });
    for (let left = 3; left--;) {
      try { add(); break; }
      catch (error) {
        entries.length = known;
        if (!left) skipped.push(leftOut(path, error));
      }
    }
  }
}

export interface BackupOptions { passphrase?: string; now?: Date }

export function createBackup(config: StateConfig, file: string, { passphrase, now = new Date() }: BackupOptions = {}): BackupResult {
  const portable = passphrase !== undefined;
  if (portable && passphrase.length < MIN_PASSPHRASE) throw refusal('backup-passphrase', `A portable backup needs a passphrase of at least ${MIN_PASSPHRASE} characters. Nothing was written.`);
  if (existsSync(file)) throw refusal('backup-exists', `${file} exists already. Nothing was written; choose another file.`);
  const places = statePlaces(config);
  sealSettings(config, places);
  const store = secretsOf(config), { units, sealed, skipped } = plan(places, portable);
  const kdf = portable ? newKdf() : undefined, keys = kdf ? passphraseKeys(passphrase!, kdf) : undefined;
  const keyId = portable ? undefined : store.ring().active;
  const scratch = mkdtempSync(join(tmpdir(), 'wm-backup-'));
  // Under another name until it is whole: whatever ends the process in between leaves nothing that looks like a backup.
  const part = `${file}.part`, zip = new ZipWriter(part), entries: ManifestEntry[] = [];
  let done = false;
  try {
    addUnits(zip, places, units, scratch, entries, skipped, portable);
    sealed.forEach(({ place, file: path }, at) => {
      if (!keys) return;
      let content: string | undefined;
      try { content = store.read(path, place.kind); }
      catch (error) {
        // Without the key none of them opens, and there is no backup. With it this one is damaged, or came from elsewhere.
        store.key(store.ring().active ?? '');
        skipped.push(leftOut(path, error));
      }
      if (content === undefined) return;
      const name = `sealed/${at}`, data = sealEntry(keys.seal, name, Buffer.from(content, 'utf8'));
      zip.add(name, data, { compress: false });
      entries.push({ name, unit: -1, sha256: sha256(data), size: data.length, sealed: { area: place.area, ...(place.profile ? { profile: place.profile } : {}), path: place.path, kind: place.kind } });
    });
    if (!entries.length) throw refusal('backup-empty', `There is nothing to back up in ${places.data}${skipped.length ? ` (${skipped.join('; ')})` : ''}. Nothing was written.`);
    const bytes = entries.reduce((sum, { size }) => sum + size, 0);
    if (entries.length >= RESTORE_LIMITS.entries || bytes > RESTORE_LIMITS.bytes) throw refusal('backup-too-large', `This backup would hold ${entries.length} files with ${bytes} bytes. A restore takes ${RESTORE_LIMITS.entries} files with ${RESTORE_LIMITS.bytes} bytes, so nothing was written.`);
    const manifest: Manifest = { formatVersion: BACKUP_FORMAT, app: runtimeBuildInfo().version, createdAt: now.toISOString(), mode: portable ? 'portable' : 'local',
      ...(kdf ? { kdf } : {}), ...(keyId ? { keyId } : {}), units, entries };
    const signKey = keys?.sign ?? (keyId ? machineSignKey(store.key(keyId)) : undefined);
    zip.add(MANIFEST, Buffer.from(JSON.stringify(signKey ? { ...manifest, signature: signature(signKey, manifest) } : manifest)));
    zip.close();
    atomicRenameSync(part, file);
    done = true;
    return { file, mode: manifest.mode, entries: entries.length, bytes, units: units.length, profiles: Object.keys(places.profiles), skipped, signed: Boolean(signKey) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    if (!done) { zip.drop(); rmSync(part, { force: true }); }
  }
}
