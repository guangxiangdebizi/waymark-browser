import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ZipReader, ZipRefused, type ZipEntry } from '../../core/archive/zip.js';
import { atomicRenameSync, atomicWriteFileSync } from '../../core/atomicWrite.js';
import { fromRoot } from '../../core/paths.js';
import { secretsOf } from '../../core/secrets/instance.js';
import type { SecretKind } from '../../core/secrets/SecretCipher.js';
import { statePlaces, type StateConfig } from '../../core/state/inventory.js';
import type { StatePlaces } from '../../core/state/registry.js';
import { isLockHolderAlive, LOCK_FILE, type UserDataLockInfo } from '../../core/userDataLock.js';
import { refusal, WaymarkError } from '../../errors.js';
import { isProfileName } from '../../profiles.js';
import { type BackupArea, type Unit, unitPath } from './archiveSpec.js';
import { machineSignKey, openEntry, passphraseKeys, signatureMatches } from './backupCrypto.js';
import { BACKUP_FORMAT, MANIFEST, type Manifest, type ManifestEntry } from './exporter.js';

/**
 * `waymark restore` (#116). Everything is checked before anything is written: the archive's shape (no entry outside its
 * folder, no link, no bomb, within the limits), its signature (the passphrase, or this machine's key), and each entry's
 * hash. Then each unit is unpacked beside its place, on the same disk, and swapped in; the old one is kept aside until
 * every unit is in. A failure puts every unit back. If putting back fails too, the old ones stay as `.restore-rollback-*`
 * beside their places, and the answer names them. A running Waymark holds these files, so restore waits until it stops.
 */
export const RESTORE_LIMITS = { entries: 200_000, bytes: 64 * 1024 ** 3, entryBytes: 4 * 1024 ** 3 - 1, ratio: 1000 };

export interface RestoreOptions { passphrase?: string; dryRun?: boolean; now?: Date; /** Tests: the rename a swap does. */ rename?: (from: string, to: string) => void }
export interface RestorePlanItem { place: string; replaces: boolean; files: number; bytes: number }
export interface RestoreResult {
  dryRun: boolean; mode: Manifest['mode']; createdAt: string; app: string; restored: number; sealed: number;
  units: RestorePlanItem[]; profiles: string[]; notes: string[]; keptAside?: string[];
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const refuse = (message: string) => refusal('restore-refused', `${message} Nothing was changed.`);

function assertStopped(places: StatePlaces): void {
  try {
    const holder = JSON.parse(readFileSync(join(places.profiles.default, LOCK_FILE), 'utf8')) as UserDataLockInfo;
    if (holder.pid !== process.pid && isLockHolderAlive(holder)) throw refusal('restore-running', 'Waymark is running on these files. Stop it (waymark stop), then restore. Nothing was changed. A dry run works while it runs.');
  } catch (error) { if (error instanceof Error && error.name === 'WaymarkError') throw error; }
}

function readManifest(zip: ZipReader, passphrase: string | undefined, config: StateConfig): { manifest: Manifest; seal?: Buffer; signed: boolean } {
  const entry = zip.find(MANIFEST);
  if (!entry) throw refuse('This is not a Waymark backup: it has no manifest.');
  let manifest: Manifest;
  try { manifest = JSON.parse(zip.data(entry).toString('utf8')) as Manifest; } catch { throw refuse('The backup manifest does not read.'); }
  if (manifest.formatVersion !== BACKUP_FORMAT) throw refuse(`This backup has format ${JSON.stringify(manifest.formatVersion)}; this Waymark reads format ${BACKUP_FORMAT}.`);
  const { signature: given, ...signed } = manifest;
  if (manifest.mode === 'portable') {
    if (passphrase === undefined) throw refusal('restore-passphrase', 'This is a portable backup: give its passphrase. Nothing was changed.');
    const keys = passphraseKeys(passphrase, manifest.kdf!);
    if (!signatureMatches(keys.sign, signed, given)) throw refuse('The passphrase is wrong, or the backup was changed since it was made.');
    return { manifest, seal: keys.seal, signed: true };
  }
  if (!manifest.keyId) return { manifest, signed: false };
  let key: Buffer;
  try { key = secretsOf(config).key(manifest.keyId); }
  catch { throw refuse('This backup was made for another computer or user: its key is not here. Make a portable backup (with a passphrase) there.'); }
  if (!signatureMatches(machineSignKey(key), signed, given)) throw refuse('The backup was changed since it was made.');
  return { manifest, signed: true };
}

/** Where a unit of the archive lands on this machine. A profile is placed in Waymark's own folders, never where the archive says. */
function targetOf(places: StatePlaces, unit: Pick<Unit, 'area' | 'profile' | 'path'>): string | undefined {
  if (unit.area !== 'profile') return unitPath(places, unit);
  if (Object.hasOwn(places.profiles, unit.profile!)) return unitPath(places, unit);
  return isProfileName(unit.profile) ? join(places.profiles.default, 'profiles', unit.profile, ...unit.path.split('/')) : undefined;
}

interface Staged { unit: Unit | ManifestEntry['sealed']; target: string; staged: string; files: number; bytes: number; sealed?: { kind: SecretKind; content: string } }

/** Every entry is read, its hash checked, and every unit written beside its place; nothing in place is touched. */
function stage(zip: ZipReader, manifest: Manifest, places: StatePlaces, seal: Buffer | undefined, stamp: string, dryRun: boolean, notes: string[]): Staged[] {
  const listed = new Map(manifest.entries.map(entry => [entry.name, entry]));
  const extra = zip.entries.filter(entry => entry.name !== MANIFEST && !entry.directory && !listed.has(entry.name));
  if (extra.length) throw refuse(`The backup holds ${extra[0].name}, which its manifest does not list.`);
  const staged = new Map<string, Staged>();
  try { stageEntries(zip, manifest, places, seal, stamp, dryRun, notes, staged); }
  catch (error) { for (const slot of staged.values()) if (slot.staged) rmSync(slot.staged, { recursive: true, force: true }); throw error; }
  return [...staged.values()];
}

function stageEntries(zip: ZipReader, manifest: Manifest, places: StatePlaces, seal: Buffer | undefined, stamp: string, dryRun: boolean, notes: string[], staged: Map<string, Staged>): void {
  for (const item of manifest.entries) {
    const entry: ZipEntry | undefined = zip.find(item.name);
    if (!entry) throw refuse(`The backup lacks ${item.name}, which its manifest lists.`);
    const data = zip.data(entry);
    if (sha256(data) !== item.sha256) throw refuse(`${item.name} is not what the backup was made with.`);
    if (item.sealed) {
      if (!seal) throw refuse(`${item.name} is sealed with a passphrase, and this backup has none.`);
      const target = targetOf(places, item.sealed);
      if (!target) { notes.push(`${item.name}: no place for it here; left out`); continue; }
      let content: string;
      try { content = openEntry(seal, item.name, data).toString('utf8'); } catch { throw refuse(`${item.name} does not open with this passphrase.`); }
      staged.set(target, { unit: item.sealed, target, staged: '', files: 1, bytes: content.length, sealed: { kind: item.sealed.kind as SecretKind, content } });
      continue;
    }
    const unit = manifest.units[item.unit];
    const target = unit && targetOf(places, unit);
    if (!unit || !target) { notes.push(`${item.name}: no place for it here; left out`); continue; }
    const inner = item.name.split('/').slice((unit.area === 'profile' ? 2 : 1) + unit.path.split('/').length).join('/');
    const slot = staged.get(target) ?? { unit, target, staged: `${target}.restore-${stamp}`, files: 0, bytes: 0 };
    staged.set(target, slot);
    slot.files++; slot.bytes += data.length;
    if (dryRun) continue;
    const file = unit.kind === 'folder' ? join(slot.staged, ...inner.split('/')) : slot.staged;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data, { mode: 0o600 });
  }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What a swap needs to know of a unit; sync (#123) puts a newer version of a profile in place the same way. Empty `staged`: the new state has none. */
export interface SwapUnit { target: string; staged: string }

/** Swaps every staged unit in, or none: the first failure puts back what was swapped. */
export function swap(units: SwapUnit[], stamp: string, rename: (from: string, to: string) => void): { aside: string[]; failure?: unknown; stuck: string[] } {
  const done: Array<{ target: string; aside?: string }> = [];
  try {
    for (const unit of units) {
      mkdirSync(dirname(unit.target), { recursive: true });
      const aside = existsSync(unit.target) ? `${unit.target}.restore-rollback-${stamp}` : undefined;
      if (aside) rename(unit.target, aside);
      done.push({ target: unit.target, ...(aside ? { aside } : {}) });
      if (unit.staged) rename(unit.staged, unit.target);
    }
    return { aside: done.flatMap(item => item.aside ?? []), stuck: [] };
  } catch (failure) {
    const stuck: string[] = [];
    for (const { target, aside } of done.reverse()) {
      try { if (existsSync(target) && aside && existsSync(aside)) rmSync(target, { recursive: true, force: true }); if (aside) rename(aside, target); else rmSync(target, { recursive: true, force: true }); }
      catch { if (aside) stuck.push(aside); }
    }
    return { aside: [], failure, stuck };
  }
}

function writeSealed(config: StateConfig, units: Staged[]): Array<{ target: string; before?: Buffer }> {
  const store = secretsOf(config), written: Array<{ target: string; before?: Buffer }> = [];
  try {
    for (const unit of units.filter(item => item.sealed)) {
      written.push({ target: unit.target, ...(existsSync(unit.target) ? { before: readFileSync(unit.target) } : {}) });
      mkdirSync(dirname(unit.target), { recursive: true });
      store.write(unit.target, unit.sealed!.kind, unit.sealed!.content);
    }
    return written;
  } catch (error) {
    for (const { target, before } of written.reverse()) { if (before) atomicWriteFileSync(target, before, { mode: 0o600 }); else rmSync(target, { force: true }); }
    throw error;
  }
}

export function restoreBackup(config: StateConfig, file: string, options: RestoreOptions = {}): RestoreResult {
  const { passphrase, dryRun = false, now = new Date(), rename = (from: string, to: string) => atomicRenameSync(from, to) } = options;
  const places = statePlaces(config);
  if (!dryRun) assertStopped(places);
  let zip: ZipReader;
  try { zip = new ZipReader(fromRoot(file), RESTORE_LIMITS); }
  catch (error) { throw refuse(error instanceof ZipRefused ? error.message : `The backup cannot be read: ${message(error)}`); }
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, ''), notes: string[] = [];
  let units: Staged[] = [];
  try {
    const { manifest, seal, signed } = readManifest(zip, passphrase, config);
    if (!signed) notes.push('This backup is not signed (no secret had been stored when it was made); each entry was checked against its hash.');
    try { units = stage(zip, manifest, places, seal, stamp, dryRun, notes); }
    catch (error) { throw error instanceof ZipRefused ? refuse(error.message) : error; }
    const result: RestoreResult = { dryRun, mode: manifest.mode, createdAt: manifest.createdAt, app: manifest.app, restored: 0, sealed: 0, notes,
      units: units.map(unit => ({ place: unit.target, replaces: existsSync(unit.target), files: unit.files, bytes: unit.bytes })),
      profiles: [...new Set(manifest.units.filter(unit => unit.area === 'profile').map(unit => unit.profile!))] };
    if (dryRun) return result;
    return finish(config, units, stamp, rename, result);
  } catch (error) {
    for (const unit of units) if (unit.staged) rmSync(unit.staged, { recursive: true, force: true });
    throw error;
  } finally { zip.close(); }
}

function finish(config: StateConfig, units: Staged[], stamp: string, rename: (from: string, to: string) => void, result: RestoreResult): RestoreResult {
  const swapped = swap(units.filter(unit => !unit.sealed), stamp, rename);
  if (swapped.failure) {
    for (const unit of units) if (unit.staged) rmSync(unit.staged, { recursive: true, force: true });
    if (swapped.stuck.length) throw new WaymarkError('USAGE', `The restore failed (${message(swapped.failure)}), and putting everything back failed too. What was there before is kept in ${swapped.stuck.join(', ')}: rename each back by removing .restore-rollback-${stamp}.`, { reason: 'restore-stuck', keptAside: swapped.stuck });
    throw refusal('restore-failed', `The restore failed (${message(swapped.failure)}). Everything was put back as it was.`);
  }
  try { writeSealed(config, units); }
  catch (error) {
    for (const unit of units.filter(item => !item.sealed)) {
      const aside = `${unit.target}.restore-rollback-${stamp}`;
      try { rmSync(unit.target, { recursive: true, force: true }); if (existsSync(aside)) rename(aside, unit.target); } catch { /* named below */ }
    }
    const stuck = units.map(unit => `${unit.target}.restore-rollback-${stamp}`).filter(path => existsSync(path));
    throw refusal(stuck.length ? 'restore-stuck' : 'restore-failed', `The secrets of the backup could not be sealed on this computer (${message(error)}). ${stuck.length ? `What was there before is kept in ${stuck.join(', ')}.` : 'Everything was put back as it was.'}`);
  }
  for (const aside of swapped.aside) rmSync(aside, { recursive: true, force: true });
  return { ...result, restored: units.filter(unit => !unit.sealed).length, sealed: units.filter(unit => unit.sealed).length };
}
