import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ZipReader, ZipRefused, type ZipEntry } from '../../core/archive/zip.js';
import { atomicRenameSync, atomicWriteFileSync } from '../../core/atomicWrite.js';
import type { AppConfig, ProfileOptions } from '../../core/options.js';
import { fromRoot } from '../../core/paths.js';
import { secretsOf } from '../../core/secrets/instance.js';
import type { SecretKind } from '../../core/secrets/SecretCipher.js';
import { type KeyRing, readOptional, type SecretStore } from '../../core/secrets/SecretStore.js';
import { declaredProfiles, settingsCandidates } from '../../core/settingsProvenance.js';
import { statePlaces, type StateConfig } from '../../core/state/inventory.js';
import type { StatePlaces } from '../../core/state/registry.js';
import { newerForms, STATE_FILE, type StateManifest } from '../../core/state/upgrade.js';
import { isLockHolderAlive, LOCK_FILE, type UserDataLockInfo } from '../../core/userDataLock.js';
import { refusal, WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE, isProfileName } from '../../profiles.js';
import { type BackupArea, RESTORE_LIMITS, type Unit, unitPath } from './archiveSpec.js';
import { machineSignKey, openEntry, passphraseKeys, signatureMatches } from './backupCrypto.js';
import { BACKUP_FORMAT, isSettings, MANIFEST, type Manifest, type ManifestEntry } from './exporter.js';

/**
 * `waymark restore` (#116). Everything is checked before anything is written: the archive's shape (no entry outside its
 * folder, no link, no bomb, within the limits), its signature (the passphrase, or this machine's key), and each entry's
 * hash. Then each unit is unpacked beside its place, on the same disk, and swapped in; the old one is kept aside until
 * every unit is in. A failure puts every unit back. If putting back fails too, the old ones stay as `.restore-rollback-*`
 * beside their places, and the answer names them. A running Waymark holds these files, so restore waits until it stops.
 */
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

const KEY_LIST = 'data/secrets/keyring.json';
/** The list of keys here; an empty one where it is gone or does not read, for which it is restored. */
const keysHere = (store: SecretStore): KeyRing => { try { return store.ring(); } catch { return { version: 1, keys: {}, files: {} }; } };

/** The key that signed a backup for this computer. Where the list of keys here is gone or names another key by now, the backup's own list says who keeps it. */
function machineKey(zip: ZipReader, store: SecretStore, id: string): Buffer {
  if (keysHere(store).keys[id]) return store.key(id);
  const list = zip.find(KEY_LIST);
  return store.keyFrom(id, list && (JSON.parse(zip.data(list).toString('utf8')) as KeyRing).keys[id]);
}

/** The keys of a backup beside those here: what it has no file for stays sealed as it is, and new secrets take the newer key. */
function joinedKeys(here: KeyRing, content: Buffer): Buffer {
  const { active, keys, files } = JSON.parse(content.toString('utf8')) as KeyRing;
  return Buffer.from(`${JSON.stringify({ ...here, active: here.active ?? active, keys: { ...keys, ...here.keys }, files: { ...files, ...here.files } }, null, 2)}\n`);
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
  try { key = machineKey(zip, secretsOf(config), manifest.keyId); }
  catch (error) { throw refuse(`This backup opens only with the key it was made with. ${message(error)} One made on another computer, or by another user, has to be a portable backup (with a passphrase).`); }
  if (!signatureMatches(machineSignKey(key), signed, given)) throw refuse('The backup was changed since it was made.');
  return { manifest, signed: true };
}

/** Where a unit of the archive lands on this machine; `places` has every account of the archive that has a place here. */
function targetOf(places: StatePlaces, unit: Pick<Unit, 'area' | 'profile' | 'path' | 'settings'>): string | undefined {
  if (unit.settings) return places.settingsFile;
  return unit.area !== 'profile' || Object.hasOwn(places.profiles, unit.profile!) ? unitPath(places, unit) : undefined;
}

/** One entry, as it went in. */
function contentOf(zip: ZipReader, item: ManifestEntry): Buffer {
  const entry: ZipEntry | undefined = zip.find(item.name);
  if (!entry) throw refuse(`The backup lacks ${item.name}, which its manifest lists.`);
  const data = zip.data(entry);
  if (sha256(data) !== item.sha256) throw refuse(`${item.name} is not what the backup was made with.`);
  return data;
}

/** A later Waymark's data would replace what is here, and then this one would not start with it (src/core/state/upgrade.ts). */
function assertKnownForms(zip: ZipReader, manifest: Manifest): void {
  const entry = manifest.entries.find(({ name }) => name === `profile/${DEFAULT_PROFILE}/${STATE_FILE}`);
  if (!entry) return;
  let state: Partial<StateManifest> | undefined;
  try { state = JSON.parse(contentOf(zip, entry).toString('utf8')) as StateManifest; } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const newer = newerForms(state?.formats);
  if (newer.length) throw refuse(`This backup is from Waymark ${state!.app}, which stores its data in a newer form (${newer.join(', ')}). Restore it with ${state!.app} or later.`);
}

const profilesIn = (settings: string): Record<string, ProfileOptions> => { try { return (JSON.parse(settings.replace(/^\uFEFF/, '')) as Pick<AppConfig, 'profiles'>).profiles ?? {}; } catch { return {}; } };

/**
 * Where everything is once the settings of the backup apply: an account may have a folder of its own in them that the
 * settings of now do not name, and the other way round. Such folders are taken from a backup this computer has signed
 * (`ours`) and from no other: the accounts of any other go into Waymark's own.
 */
function placesAfter(config: StateConfig, zip: ZipReader, manifest: Manifest, ours: boolean, notes: string[]): StatePlaces {
  const now = statePlaces(config), brought = new Map<string, string>();
  for (const [index, unit] of manifest.units.entries()) {
    const entry = isSettings(unit) ? manifest.entries.find(item => item.unit === index) : undefined;
    if (entry) brought.set(targetOf(now, unit)!, contentOf(zip, entry).toString('utf8'));
  }
  const given = (file: string): Record<string, ProfileOptions> => {
    const text = brought.get(file), found = profilesIn(text ?? readOptional(file) ?? '');
    if (text !== undefined && !ours) for (const [name, { userDataDir, ...rest }] of Object.entries(found)) {
      if (userDataDir) notes.push(`The settings give ${name} the folder ${userDataDir}. What the backup has of it goes into Waymark's own folder, because this computer has not signed the backup.`);
      found[name] = rest;
    }
    return found;
  };
  // Without settings, an account that was taken out of them has the folder its name gives it.
  const profiles: Record<string, ProfileOptions> = Object.fromEntries(manifest.units.flatMap(({ profile }) => isProfileName(profile) && profile !== DEFAULT_PROFILE ? [[profile, {}]] : []));
  Object.assign(profiles, declaredProfiles(config), ...settingsCandidates(config as AppConfig).map(file => given(fromRoot(file))));
  return statePlaces({ ...config, profiles });
}

interface Staged { unit: Unit | ManifestEntry['sealed']; target: string; staged: string; files: number; bytes: number; sealed?: { kind: SecretKind; content: string } }

/** A backup that is read: what opens it, and where it goes. */
interface Reading { zip: ZipReader; manifest: Manifest; seal?: Buffer; places: StatePlaces; keys: KeyRing; stamp: string; dryRun: boolean; notes: string[] }

/** Every entry is read, its hash checked, and every unit written beside its place; nothing in place is touched. */
function stage(reading: Reading): Staged[] {
  const { zip, manifest } = reading;
  const listed = new Map(manifest.entries.map(entry => [entry.name, entry]));
  const extra = zip.entries.filter(entry => entry.name !== MANIFEST && !entry.directory && !listed.has(entry.name));
  if (extra.length) throw refuse(`The backup holds ${extra[0].name}, which its manifest does not list.`);
  const staged = new Map<string, Staged>();
  try { stageEntries(reading, staged); }
  catch (error) { for (const slot of staged.values()) if (slot.staged) rmSync(slot.staged, { recursive: true, force: true }); throw error; }
  return [...staged.values()];
}

function stageEntries({ zip, manifest, seal, places, keys, stamp, dryRun, notes }: Reading, staged: Map<string, Staged>): void {
  for (const item of manifest.entries) {
    const data = contentOf(zip, item);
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
    writeFileSync(file, item.name === KEY_LIST ? joinedKeys(keys, data) : data, { mode: 0o600 });
  }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** What a swap needs to know of a unit; sync (#123) puts a newer version of a profile in place the same way. Empty `staged`: the new state has none. */
export interface SwapUnit { target: string; staged: string }

/** Swaps every staged unit in, or none: the first failure puts back what was swapped, and `undo` does when what comes after fails. Both name what could not be put back. */
export function swap(units: SwapUnit[], stamp: string, rename: (from: string, to: string) => void): { aside: string[]; failure?: unknown; stuck: string[]; undo: () => string[] } {
  const done: Array<{ target: string; aside?: string }> = [];
  const undo = () => done.reverse().flatMap(({ target, aside }) => {
    try { if (existsSync(target) && aside && existsSync(aside)) rmSync(target, { recursive: true, force: true }); if (aside) rename(aside, target); else rmSync(target, { recursive: true, force: true }); return []; }
    catch { return aside ? [aside] : []; }
  });
  try {
    for (const unit of units) {
      mkdirSync(dirname(unit.target), { recursive: true });
      const aside = existsSync(unit.target) ? `${unit.target}.restore-rollback-${stamp}` : undefined;
      if (aside) rename(unit.target, aside);
      done.push({ target: unit.target, ...(aside ? { aside } : {}) });
      if (unit.staged) rename(unit.staged, unit.target);
    }
    return { aside: done.flatMap(item => item.aside ?? []), stuck: [], undo };
  } catch (failure) { return { aside: [], failure, stuck: undo(), undo }; }
}

/** The files to swap. Beside a database lies what a process that was killed had written and not put into it yet: left there, SQLite would write that into the new one. */
const partsOf = (units: Staged[]): SwapUnit[] => units.filter(unit => !unit.sealed).flatMap(unit => [
  ...((unit.unit as Unit).kind === 'sqlite' ? ['-wal', '-journal', '-shm'].map(end => unit.target + end).filter(file => existsSync(file)).map(target => ({ target, staged: '' })) : []), unit]);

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
  if (!dryRun) assertStopped(statePlaces(config));
  let zip: ZipReader;
  try { zip = new ZipReader(fromRoot(file), RESTORE_LIMITS); }
  catch (error) { throw refuse(error instanceof ZipRefused ? error.message : `The backup cannot be read: ${message(error)}`); }
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, ''), notes: string[] = [];
  let units: Staged[] = [];
  try {
    const { manifest, seal, signed } = readManifest(zip, passphrase, config);
    if (!signed) notes.push('This backup is not signed (no secret had been stored when it was made); each entry was checked against its hash.');
    try {
      assertKnownForms(zip, manifest);
      units = stage({ zip, manifest, seal, places: placesAfter(config, zip, manifest, signed && manifest.mode === 'local', notes), keys: keysHere(secretsOf(config)), stamp, dryRun, notes });
    } catch (error) { throw error instanceof ZipRefused ? refuse(error.message) : error; }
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
  const swapped = swap(partsOf(units), stamp, rename);
  if (swapped.failure) {
    for (const unit of units) if (unit.staged) rmSync(unit.staged, { recursive: true, force: true });
    if (swapped.stuck.length) throw new WaymarkError('USAGE', `The restore failed (${message(swapped.failure)}), and putting everything back failed too. What was there before is kept in ${swapped.stuck.join(', ')}: rename each back by removing .restore-rollback-${stamp}.`, { reason: 'restore-stuck', keptAside: swapped.stuck });
    throw refusal('restore-failed', `The restore failed (${message(swapped.failure)}). Everything was put back as it was.`);
  }
  try { writeSealed(config, units); }
  catch (error) {
    const stuck = swapped.undo();
    throw refusal(stuck.length ? 'restore-stuck' : 'restore-failed', `The secrets of the backup could not be sealed on this computer (${message(error)}). ${stuck.length ? `What was there before is kept in ${stuck.join(', ')}.` : 'Everything was put back as it was.'}`);
  }
  for (const aside of swapped.aside) rmSync(aside, { recursive: true, force: true });
  return { ...result, restored: units.filter(unit => !unit.sealed).length, sealed: units.filter(unit => unit.sealed).length };
}
