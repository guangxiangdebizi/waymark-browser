import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import { SYNC_SECRETS } from '../core/secrets/artifacts.js';
import type { SecretStore } from '../core/secrets/SecretStore.js';
import { SYNC_JAR_FILE, SYNC_STATE_FILE, type JarCookie, type PlaceSecrets, type PlaceSettings } from '../core/syncPorts.js';
import type { Computer, VersionMark } from './claims.js';
import type { FieldMarks, FileCache } from './payload.js';

/**
 * What this computer remembers of its synced profiles (#123). Each profile's part lies in its own folder, so that it
 * goes to the trash and comes back with the profile; the places and this computer's id are in data/sync. Nothing of
 * it is secret: passphrases, passwords and cookies are in files sealed by src/core/secrets.
 */
export interface KnownVersion extends VersionMark { ancestors: string[]; at: string; computer: Computer; content: string }
/** Why a person has to look at this computer's copy before it is sent. */
export interface Review { since: string; why: 'crash' | 'stopped' }
export interface ProfileState {
  version: 1;
  place: string;
  /** The browser folder that holds the data, relative to the profile's: '' for its own Chromium, else engine-chrome and so on. */
  folder?: string;
  engine?: string;
  browserVersion?: string;
  /** The version this computer's copy comes from. */
  base?: KnownVersion;
  /** This computer's copy has something that no version has. */
  changed?: true;
  /** The lease is this computer's: a browser runs, or its last version has not been sent yet. */
  held?: true;
  /** `given`: its browser has had its cookies, so it may have been used. */
  open?: { folder: string; since: string; given?: true };
  review?: Review;
  /** A person said to open it although the storage could not say whether that is safe. */
  anyway?: true;
  /** Claims a person passed over: computer → number. */
  over?: Record<string, number>;
  /** What a person has agreed to for this computer, such as another system: `os:win32`. */
  agreed?: string[];
  /** A newer version is being put in place; if this is still here at a start, it is put in place again. */
  placing?: { version: VersionMark; stamp: string };
  fields?: FieldMarks;
  keyId?: string;
  files?: FileCache;
  /** The last time old versions were cleared away, and the pieces nobody needed then: they go the next time, if that is still so. */
  cleaned?: { at: string; loose: string[] };
}

const readJson = <T>(file: string): T | undefined => { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return undefined; } };

export const stateFile = (profileDir: string): string => join(profileDir, SYNC_STATE_FILE);
export function readState(profileDir: string): ProfileState | undefined {
  const file = stateFile(profileDir);
  if (!existsSync(file)) return undefined;
  const state = readJson<ProfileState>(file);
  // Not taken for "not synced": the profile would run on beside the other computers without a word.
  if (!state || state.version !== 1 || typeof state.place !== 'string') throw new Error(`${file} does not read. Turn sync off and on again for this profile, or restore the file.`);
  return state;
}
export function writeState(profileDir: string, state: ProfileState): void { mkdirSync(profileDir, { recursive: true }); atomicWriteFileSync(stateFile(profileDir), JSON.stringify(state), { mode: 0o600 }); }
export function dropState(profileDir: string): void { rmSync(stateFile(profileDir), { force: true }); }

// ----- the cookies between two browsers -----
export function readJar(store: SecretStore, profileDir: string): JarCookie[] | undefined {
  const text = store.read(join(profileDir, SYNC_JAR_FILE), 'session-cookies');
  return text === undefined ? undefined : (JSON.parse(text) as { cookies: JarCookie[] }).cookies;
}
export const writeJar = (store: SecretStore, profileDir: string, cookies: JarCookie[]): void => store.write(join(profileDir, SYNC_JAR_FILE), 'session-cookies', JSON.stringify({ cookies }));
export const dropJar = (store: SecretStore, profileDir: string): void => store.remove(join(profileDir, SYNC_JAR_FILE));

// ----- places -----
export interface Place { id: string; provider: string; settings: PlaceSettings }
export interface PlaceSecretsEntry { passphrase: string; secrets: PlaceSecrets }

export class Places {
  private readonly folder: string;
  constructor(settingsFile: string, private readonly store: SecretStore) { this.folder = join(dirname(resolve(settingsFile)), 'sync'); }

  private get file(): string { return join(this.folder, 'places.json'); }
  list(): Place[] {
    if (!existsSync(this.file)) return [];
    const data = readJson<{ version: number; places: Place[] }>(this.file);
    if (data?.version !== 1 || !Array.isArray(data.places)) throw new Error(`${this.file} does not read.`);
    return data.places;
  }
  get(id: string): Place | undefined { return this.list().find(place => place.id === id); }
  find(provider: string, settings: PlaceSettings): Place | undefined { const same = JSON.stringify(settings); return this.list().find(place => place.provider === provider && JSON.stringify(place.settings) === same); }

  private secrets(): Record<string, PlaceSecretsEntry> {
    const text = this.store.read(join(this.store.root, SYNC_SECRETS), 'sync');
    return text === undefined ? {} : (JSON.parse(text) as { places: Record<string, PlaceSecretsEntry> }).places;
  }
  secretsOf(id: string): PlaceSecretsEntry | undefined { return this.secrets()[id]; }

  /** The secret part first: a place whose passphrase could not be kept is no place. */
  save(place: Omit<Place, 'id'>, entry: PlaceSecretsEntry): Place {
    const known = this.find(place.provider, place.settings), id = known?.id ?? randomBytes(6).toString('hex');
    this.store.write(join(this.store.root, SYNC_SECRETS), 'sync', JSON.stringify({ places: { ...this.secrets(), [id]: entry } }));
    if (!known) this.write([...this.list(), { id, ...place }]);
    return known ?? { id, ...place };
  }

  /** The last profile kept there is gone: its passphrase has no use here any more. */
  forget(id: string): void {
    this.write(this.list().filter(place => place.id !== id));
    const { [id]: gone, ...rest } = this.secrets(), file = join(this.store.root, SYNC_SECRETS);
    if (!gone) return;
    if (Object.keys(rest).length) this.store.write(file, 'sync', JSON.stringify({ places: rest })); else this.store.remove(file);
  }

  private write(places: Place[]): void { mkdirSync(this.folder, { recursive: true }); atomicWriteFileSync(this.file, JSON.stringify({ version: 1, places }, null, 2), { mode: 0o600 }); }

  /**
   * This computer, as the others see it. A copied data folder on another computer must not speak with the same voice,
   * or neither would see the other: the id belongs to the computer's name, and another name gets a new one.
   */
  computer(name = hostname()): Computer {
    const file = join(this.folder, 'computer.json'), known = readJson<Computer & { version: number }>(file);
    if (known?.version === 1 && known.name === name && /^[0-9a-f]{12}$/.test(known.id)) return { id: known.id, name, os: process.platform };
    const computer = { id: randomBytes(6).toString('hex'), name, os: process.platform };
    mkdirSync(this.folder, { recursive: true });
    atomicWriteFileSync(file, JSON.stringify({ version: 1, ...computer }));
    return computer;
  }
}
