import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { filesOfFolder, sealedPlaces, unitPath, unitsOf, type BackupArea, type Unit } from './archiveSpec.js';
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
const entryName = (unit: Pick<Unit, 'area' | 'profile' | 'path'>, inner?: string) =>
  [unit.area === 'profile' ? `profile/${unit.profile}` : unit.area, unit.path, ...(inner ? [inner] : [])].join('/');

/** A database as one consistent file, also while it is open; a copy of its bytes where SQLite cannot read it. */
function snapshot(file: string, scratch: string): Buffer {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const target = join(scratch, `snapshot-${Math.random().toString(36).slice(2)}`);
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try { db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`); } finally { db.close(); }
    return readFileSync(target);
  } catch { return readFileSync(file); } finally { rmSync(target, { force: true }); }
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

const isSettings = (unit: Unit) => unit.area === 'data' && /^(electron-)?settings\.json$/.test(unit.path);
/** A folder of this machine means nothing on another one (src/core/profileSchema.ts): a profile there uses Waymark's own. */
function withoutLocalFolders(content: Buffer): Buffer {
  const data = JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')) as { profiles?: Record<string, Record<string, unknown>> };
  for (const profile of Object.values(data.profiles ?? {})) delete profile.userDataDir;
  return Buffer.from(JSON.stringify(data, null, 2));
}

function addUnits(zip: ZipWriter, places: StatePlaces, units: Unit[], scratch: string, entries: ManifestEntry[], skipped: string[], portable: boolean): number {
  let bytes = 0;
  const put = (name: string, unit: number, data: Buffer) => { zip.add(name, data); entries.push({ name, unit, sha256: sha256(data), size: data.length }); bytes += data.length; };
  units.forEach((unit, index) => {
    const path = unitPath(places, unit);
    try {
      if (unit.kind === 'folder') for (const inner of filesOfFolder(path)) put(entryName(unit, inner), index, readFileSync(join(path, ...inner.split('/'))));
      else put(entryName(unit), index, unit.kind === 'sqlite' ? snapshot(path, scratch) : portable && isSettings(unit) ? withoutLocalFolders(readFileSync(path)) : readFileSync(path));
    } catch (error) { skipped.push(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
  });
  return bytes;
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
    let bytes = addUnits(zip, places, units, scratch, entries, skipped, portable);
    sealed.forEach(({ place }, at) => {
      if (!keys) return;
      const content = store.read(unitPath(places, place), place.kind);
      if (content === undefined) return;
      const name = `sealed/${at}`, data = sealEntry(keys.seal, name, Buffer.from(content, 'utf8'));
      zip.add(name, data, { compress: false });
      entries.push({ name, unit: -1, sha256: sha256(data), size: data.length, sealed: { area: place.area, ...(place.profile ? { profile: place.profile } : {}), path: place.path, kind: place.kind } });
      bytes += data.length;
    });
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
    if (!done) { try { zip.close(); } catch { /* already closed */ } rmSync(part, { force: true }); }
  }
}
