/**
 * Sync of a profile between a person's own computers (#123), as the layers below src/sync see it: what a storage must
 * do, and what a browser that starts or closes has to ask. Without a sync service in this process nothing here acts.
 */

/** Where one thing is kept, and which version of it this is, when the storage names versions (an ETag). */
export interface StoredObject { data: Buffer; tag?: string }

/**
 * Storage that belongs to the person: a folder, a WebDAV share, an S3 bucket. It only ever gets sealed bytes. Keys are
 * relative, with `/`. Every method throws SYNC_OFFLINE when the storage cannot be reached; "not there" is an answer.
 */
export interface SyncStorage {
  /** What a person calls it: the folder, or the host and bucket. No password. */
  readonly where: string;
  read(key: string): Promise<StoredObject | undefined>;
  /** The names directly inside a folder of keys. */
  list(folder: string): Promise<string[]>;
  /** Writes something new; false when that key is taken. Whether two computers can both hear "written" is `swaps`. */
  create(key: string, data: Buffer): Promise<{ tag?: string } | false>;
  /** Writes over exactly the version `tag`; false when another one is there. Storages that cannot do it leave it out. */
  replace?(key: string, data: Buffer, tag: string): Promise<{ tag?: string } | false>;
  remove(key: string): Promise<void>;
  /** The storage's own clock, from its last answer, so that times shown do not depend on a computer's clock. */
  clock?(): number | undefined;
}

/** What a person gives to use a storage. The secret part goes to the secret store, the rest to data/sync/places.json. */
export interface PlaceSettings { [name: string]: string | undefined }
export interface PlaceSecrets { [name: string]: string | undefined }

/** Fills the capability slot `sync.storage`. `manifest.dataEgress` says whether what it stores leaves this computer. */
export interface SyncStorageProvider {
  readonly manifest: { id: string; version: string; kind: 'storage'; runtime: 'node' | 'python' | 'external-process'; dataEgress: 'local-only' | 'remote'; description: string };
  open(settings: PlaceSettings, secrets: PlaceSecrets): SyncStorage;
  /** As every provider has one: opens the storage. */
  invoke(input: { settings: PlaceSettings; secrets: PlaceSecrets }): Promise<SyncStorage>;
}

/** Cookies as DevTools gives and takes them; src/sync keeps them as they are. */
export type JarCookie = Record<string, unknown> & { name: string; value: string; domain: string; path: string };
export interface JarPort {
  read(): Promise<JarCookie[]>;
  /** What the browser holds afterwards is `cookies`; those it refused are named, never with their value. */
  replace(cookies: JarCookie[]): Promise<{ refused: string[] }>;
}

export interface OpeningBrowser { profile: string; engine: string; userDir: string; executablePath: string; version?: string }

/** What one running browser of a synced profile tells the sync service. */
export interface SyncWatch {
  /** Before the first page: gives the browser the cookies that came with a newer version. */
  opened(jar: JarPort): Promise<void>;
  /** Waymark is about to close it, and it still answers. */
  closing(jar: JarPort): Promise<void>;
  /** Its process has ended. `clean`: it ended by itself or because it was asked, not by a crash or a kill. */
  closed(clean: boolean): Promise<void>;
}

export interface SyncGate {
  /** Before a browser starts on a profile's folder: takes the lease and brings the folder up to date, or refuses. */
  before(browser: OpeningBrowser): Promise<void>;
  watch(profile: string, userDir: string): SyncWatch | undefined;
  /** Its last tab is about to close, and in Chrome the session ends with it: its cookies are looked at once more. */
  lastTab(profile: string): Promise<void>;
}

/** In a synced profile's own folder: which version it holds and whether a browser has it open. No secret in it. */
export const SYNC_STATE_FILE = 'waymark-sync.json';
/** The profile's cookies between two browsers, sealed by src/core/secrets. */
export const SYNC_JAR_FILE = 'waymark-sync-cookies.enc';

const gates = new WeakMap<object, SyncGate>();
export function setSyncGate(config: object, gate: SyncGate | undefined): void { if (gate) gates.set(config, gate); else gates.delete(config); }
export const syncGateOf = (config: object): SyncGate | undefined => gates.get(config);
