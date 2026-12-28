import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MIN_PASSPHRASE } from '../browser/backup/backupCrypto.js';
import { createProfile } from '../browser/session/ProfileLifecycle.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { jarOf } from '../browser/cookies/cdpJar.js';
import { secretsOf } from '../core/secrets/instance.js';
import { statePlaces } from '../core/state/inventory.js';
import { type OpeningBrowser, setSyncGate, SYNC_JAR_FILE, type JarPort, type PlaceSecrets, type PlaceSettings, type SyncGate, type SyncStorage, type SyncStorageProvider, type SyncWatch } from '../core/syncPorts.js';
import { refusal, usage, WaymarkError } from '../errors.js';
import { checkProfile, DEFAULT_PROFILE, isAnonymousProfile, isProfileName, profileDataDir } from '../profiles.js';
import type { Computer } from './claims.js';
import { CARRIED, hostOf, liveOf } from './host.js';
import { PROFILES } from './layout.js';
import { SyncedProfile, type SyncEvent } from './profile.js';
import { dropJar, dropState, type Place, Places, type ProfileState, readJar, readState, writeState } from './state.js';
import { type ProfileSyncStatus, statusOf } from './status.js';
import { swapsVersions } from './storage/probe.js';
import { Vault } from './vault.js';
import { VersionList } from './versions.js';

export interface PlaceRequest { /** A place that is known here already. */ place?: string; storage?: string; settings?: PlaceSettings; secrets?: PlaceSecrets; passphrase?: string }
export interface ResolveRequest { keep?: string; openAnyway?: boolean; agree?: boolean }
/** A profile that another computer keeps in a storage. */
export interface OfferedProfile { profile: string; computer: string; at: string; /** Kept in sync here already. */ synced: boolean; /** There is one of this name here. */ here: boolean }
export interface PlaceInfo { id: string; where: string; storage: string; profiles: string[]; ready: boolean }
export interface SyncServiceOptions {
  computerName?: string;
  /** How often a folder is looked at; a storage behind HTTP three times as rarely. */
  everyMs?: number;
  notice?: (profile: string, event: SyncEvent) => void;
}

const services = new WeakMap<object, SyncService>();
/** The sync of the Waymark with this configuration, once its server runs. */
export const syncServiceOf = (config: object): SyncService | undefined => services.get(config);

/** How long turning sync on waits for the first version to be sent or taken. */
const FIRST_WAIT_MS = 20_000;
const EVERY_MS = 60_000, HTTP_TIMES = 3;
interface Opened { place: Place; storage: SyncStorage; vault: Vault }

/**
 * Profiles kept in sync between a person's own computers (#123): which ones, where, and the moments something is due.
 * What happens to one profile is in profile.ts. Everything here is a person's to ask for, except the status.
 */
export class SyncService implements SyncGate {
  readonly places: Places;
  readonly me: Computer;
  private readonly opened = new Map<string, Opened>();
  private readonly profiles = new Map<string, { synced: SyncedProfile; dir: string; place: string }>();
  private timer?: NodeJS.Timeout;
  private rounds = 0;

  constructor(private readonly s: RuntimeState, private readonly options: SyncServiceOptions = {}) {
    this.places = new Places(s.config.settingsFile, secretsOf(s.config));
    this.me = this.places.computer(options.computerName);
  }

  // ----- when -----
  /** Browsers of the Waymark before this one have been taken over by now; an open profile without one ended badly. */
  async start(): Promise<void> {
    setSyncGate(this.s.config, this);
    services.set(this.s.config, this);
    for (const name of this.names()) {
      try { await this.of(name)?.resume(Boolean(liveOf(this.s, name))); } catch (error) { this.tell(name, error); }
    }
    const everyMs = this.options.everyMs ?? EVERY_MS;
    if (everyMs) { this.timer = setInterval(() => void this.round(), everyMs); this.timer.unref(); void this.round(); }
  }

  /** The gate stays: the browsers that close after this are sent all the same. */
  stop(): void { clearInterval(this.timer); }

  private async round(): Promise<void> {
    const { rounds } = this;
    this.rounds++;
    for (const name of this.names()) {
      try {
        const synced = this.of(name);
        if (!synced || rounds % HTTP_TIMES && this.opened.get(synced.now.place)?.storage.replace) continue;
        await this.attend(name, synced);
      } catch (error) { this.tell(name, error); }
    }
  }

  private async attend(name: string, synced: SyncedProfile): Promise<void> {
    const live = liveOf(this.s, name);
    if (live) await synced.look(jarOf(live.browser));
    await synced.catchUp();
  }

  private readonly told = new Map<string, string>();
  private tell(name: string, error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    if (this.told.get(name) !== text) console.error(`Sync of ${name}: ${text}`);
    this.told.set(name, text);
  }

  private names(): string[] { return [DEFAULT_PROFILE, ...Object.keys(this.s.config.profiles ?? {}).filter(name => name !== DEFAULT_PROFILE)]; }

  // ----- the gate -----
  async before(browser: OpeningBrowser): Promise<void> { await this.of(browser.profile)?.before(browser); }

  watch(profile: string, userDir: string): SyncWatch | undefined {
    const dir = profileDataDir(this.s.config, profile), synced = this.of(profile);
    if (!synced) return this.lastCookies(dir);
    return synced.now.open?.folder === relative(dir, userDir).split(sep).join('/') ? synced : undefined;
  }

  async lastTab(profile: string): Promise<void> {
    try { const synced = this.of(profile), live = liveOf(this.s, profile); if (synced && live) await synced.look(jarOf(live.browser)); } catch (error) { this.tell(profile, error); }
  }

  /** Sync was turned off before its browser had the cookies of the last version: it gets them now, and that is the end of it. */
  private lastCookies(dir: string): SyncWatch | undefined {
    if (!existsSync(join(dir, SYNC_JAR_FILE))) return undefined;
    const store = secretsOf(this.s.config), nothing = async () => undefined;
    return { opened: async (jar: JarPort) => { const cookies = readJar(store, dir); if (cookies) await jar.replace(cookies); dropJar(store, dir); }, closing: nothing, closed: nothing };
  }

  // ----- profiles and places -----
  /** The sync of a profile, or undefined where it is off. Throws where it is on and cannot work. */
  of(name: string): SyncedProfile | undefined {
    if (!this.names().includes(name)) { this.profiles.delete(name); return undefined; }
    const dir = profileDataDir(this.s.config, name), state = readState(dir), known = this.profiles.get(name);
    if (!state) { this.profiles.delete(name); return undefined; }
    if (known && known.dir === dir && known.place === state.place) return known.synced;
    const { vault, storage } = this.open(state.place);
    const synced = new SyncedProfile(name, hostOf(this.s, name, event => this.options.notice?.(name, event)), vault, { storage, me: this.me });
    this.profiles.set(name, { synced, dir, place: state.place });
    return synced;
  }

  private provider(id: string): SyncStorageProvider {
    const full = id.includes('.') ? id : `sync.storage.${id}`, found = this.providers().find(({ manifest }) => manifest.id === full);
    if (!found) throw usage(`There is no sync storage ${JSON.stringify(id)}. There is: ${this.providers().map(({ manifest }) => manifest.id.replace('sync.storage.', '')).join(', ')}.`);
    return found;
  }
  providers(): SyncStorageProvider[] {
    return this.s.capabilities.list().filter(({ kind }) => kind === 'storage').map(({ id }) => this.s.capabilities.get(id) as unknown as SyncStorageProvider);
  }

  private open(id: string): Opened {
    const known = this.opened.get(id);
    if (known) return known;
    const place = this.places.get(id), entry = place && this.places.secretsOf(id);
    if (!place || !entry) throw new WaymarkError('SYNC_NEEDS_PERSON', `The passphrase of the sync storage${place ? ` ${Object.values(place.settings)[0]}` : ''} is not on this computer any more. Turn sync off and on again for the profile and give it once more. Nothing was opened.`, { reason: 'passphrase' });
    const storage = this.provider(place.provider).open(place.settings, entry.secrets), opened = { place, storage, vault: new Vault(storage, entry.passphrase) };
    this.opened.set(id, opened);
    return opened;
  }

  // ----- what people and agents see -----
  computer(): string { return this.me.name; }

  statusOf(name: string): ProfileSyncStatus | undefined {
    try { const synced = this.of(name); return synced && statusOf(synced, { id: synced.now.place, where: this.open(synced.now.place).storage.where }); }
    catch (error) { const message = error instanceof Error ? error.message : String(error); return { profile: name, state: 'problem', text: message, message, needsPerson: true, where: '', place: '' }; }
  }
  status(): ProfileSyncStatus[] { return this.names().flatMap(name => this.statusOf(name) ?? []); }

  placesInfo(): PlaceInfo[] {
    const used = this.names().flatMap(name => { try { const state = readState(profileDataDir(this.s.config, name)); return state ? [[name, state.place] as const] : []; } catch { return []; } });
    return this.places.list().map(place => {
      let where = Object.values(place.settings).filter(Boolean)[0] ?? place.id, ready = true;
      try { ({ storage: { where } } = this.open(place.id)); } catch { ready = false; }
      return { id: place.id, where, storage: place.provider, profiles: used.filter(([, id]) => id === place.id).map(([name]) => name), ready };
    });
  }

  /** The storage a person names, opened with its passphrase, before anything is written there or here. */
  private async reach(request: PlaceRequest): Promise<{ storage: SyncStorage; vault: Vault; save: () => Place }> {
    if (request.place) { const { place, storage, vault } = this.open(request.place); return { storage, vault, save: () => place }; }
    const provider = this.provider(request.storage ?? this.s.config.capabilities.syncStorage ?? 'folder'), settings = Object.fromEntries(Object.entries(request.settings ?? {}).filter(([, value]) => value?.trim()).map(([name, value]) => [name, value!.trim()]));
    if (settings.folder) settings.folder = this.checkedFolder(settings.folder);
    const known = this.places.find(provider.manifest.id, settings);
    if (known && !request.passphrase) return await this.reach({ place: known.id });
    const { passphrase = '' } = request, secrets = request.secrets ?? {};
    if (passphrase.length < MIN_PASSPHRASE) throw refusal('sync-passphrase', `Sync needs a passphrase of at least ${MIN_PASSPHRASE} characters. The same one opens the profiles on your other computers. Nothing was changed.`);
    if (!secretsOf(this.s.config).usable()) throw refusal('sync-secrets', 'This computer has no key store that Waymark can use, so the passphrase could only be kept in plain text, and that is not done. See `waymark secrets status`. Nothing was changed.');
    const storage = provider.open(settings, secrets), vault = new Vault(storage, passphrase);
    await vault.open();
    return { storage, vault, save: () => {
      const place = this.places.save({ provider: provider.manifest.id, settings }, { passphrase, secrets });
      this.opened.set(place.id, { place, storage, vault });
      return place;
    } };
  }

  private checkedFolder(folder: string): string {
    if (!isAbsolute(folder)) throw refusal('sync-folder', `Give the full path of the folder, not ${JSON.stringify(folder)}. Nothing was changed.`);
    const path = resolve(folder), { data, profiles } = statePlaces(this.s.config);
    let there = false;
    try { there = statSync(path).isDirectory(); } catch { /* said below */ }
    if (!there) throw refusal('sync-folder', `There is no folder ${path} on this computer. Make it first, or connect the drive it is on. Nothing was changed.`);
    if ([data, ...Object.values(profiles)].some(own => path === resolve(own) || path.startsWith(resolve(own) + sep))) throw refusal('sync-folder', `${path} belongs to this Waymark's own data. Choose a folder that your other computers get as well. Nothing was changed.`);
    return path;
  }

  /** The profiles that other computers keep there, for a person who wants one of them here. */
  async offered(request: PlaceRequest): Promise<OfferedProfile[]> {
    const { storage, vault } = await this.reach(request), keys = await vault.open();
    const synced = new Set(this.status().map(({ profile }) => profile)), here = new Set(this.names()), found = new Map<string, OfferedProfile>();
    for (const tag of await storage.list(PROFILES)) for (const key of keys) {
      const version = await new VersionList(storage).newest({ keys: key, tag });
      if (version && (found.get(version.profile)?.at ?? '') < version.at) found.set(version.profile, { profile: version.profile, computer: version.computer.name, at: version.at, synced: synced.has(version.profile), here: here.has(version.profile) });
    }
    return [...found.values()].sort((a, b) => (a.profile < b.profile ? -1 : 1));
  }

  // ----- a person's decisions -----
  private async carriedBrowser(name: string): Promise<{ engine: string; folder: string; version?: string }> {
    if (this.s.shards?.isEnabled()) throw refusal('sync-shards', 'Sync does not work with engine shards yet. Turn the shards off first. Nothing was changed.');
    if (isAnonymousProfile(this.s.config, name)) throw refusal('sync-anonymous', `Profile ${name} forgets everything when it closes, so there is nothing to keep in sync. Nothing was changed.`);
    const browser = await hostOf(this.s, name, () => undefined).browser();
    if (!(CARRIED as readonly string[]).includes(browser.engine)) throw refusal('sync-engine', `Profile ${name} runs in ${browser.engine === 'electron' ? "Waymark's own window" : browser.engine}, and sync carries profiles of Chrome, Edge and Chromium. Give it one of these browsers first (engine). Nothing was changed.`);
    return browser;
  }

  /** Keeps a profile in sync. One that is only on another computer yet is made here. */
  async enable(name: string, request: PlaceRequest): Promise<ProfileSyncStatus> {
    if (this.of(name)) throw refusal('sync-on', `Profile ${name} is kept in sync already. Turn it off first to use another storage. Nothing was changed.`);
    const { storage, vault, save } = await this.reach(request), exists = this.names().includes(name);
    if (!exists) {
      if (!isProfileName(name) || !(await this.offered(request)).some(({ profile }) => profile === name)) throw usage(`There is no profile ${name} here or in ${storage.where}.`);
    } else await this.carriedBrowser(name);
    if (!(await vault.open()).length) await vault.setUp(await swapsVersions(storage) ? 'swap' : 'claims');
    if (!exists) await createProfile(this.s, name);
    const place = save(), dir = profileDataDir(this.s.config, name);
    try {
      const { folder, engine, version } = await this.carriedBrowser(name), live = liveOf(this.s, name);
      const state: ProfileState = { version: 1, place: place.id, folder, engine, ...(version ? { browserVersion: version } : {}) };
      writeState(dir, state);
      const synced = this.of(name)!;
      if (live) await synced.adopt(relative(dir, live.userDir).split(sep).join('/')); else await synced.begin();
    } catch (error) { dropState(dir); this.profiles.delete(name); this.tidy(place.id); throw error; }
    // A large profile goes on being sent after the answer; the status says so.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.of(name)!.catchUp(), new Promise<void>(resolve => { timer = setTimeout(resolve, FIRST_WAIT_MS); })]);
    clearTimeout(timer);
    return this.statusOf(name)!;
  }

  /** Turns it off here. What is in the storage stays for the other computers, and what is here stays here. */
  async disable(name: string): Promise<{ profile: string; off: true; told: boolean }> {
    checkProfile(this.s.config, name);
    const dir = profileDataDir(this.s.config, name), state = readState(dir);
    if (!state) throw refusal('sync-off', `Profile ${name} is not kept in sync. Nothing was changed.`);
    let synced: SyncedProfile | undefined, told = false;
    try { synced = this.of(name); } catch { /* its passphrase is gone: there is nobody to tell */ }
    if (synced) told = await synced.leave();
    // A closed profile whose newest cookies its browser has not had yet keeps them until it opens.
    dropState(dir);
    if (state.open || state.review) dropJar(secretsOf(this.s.config), dir);
    this.profiles.delete(name);
    this.tidy(state.place);
    return { profile: name, off: true, told };
  }

  private tidy(place: string): void {
    if (this.placesInfo().find(({ id }) => id === place)?.profiles.length !== 0) return;
    this.places.forget(place);
    this.opened.delete(place);
  }

  private on(name: string): SyncedProfile {
    checkProfile(this.s.config, name);
    const synced = this.of(name);
    if (!synced) throw refusal('sync-off', `Profile ${name} is not kept in sync. Turn that on first (\`waymark sync enable ${name} --folder FOLDER\`, or the profile's menu). Nothing was changed.`);
    return synced;
  }

  async push(name: string): Promise<ProfileSyncStatus & { sent?: { bytes: number; files: number } }> { const version = await this.on(name).sendNow(); return { ...this.statusOf(name)!, ...(version ? { sent: { bytes: version.sent, files: version.files } } : {}) }; }
  async pull(name: string): Promise<ProfileSyncStatus & { taken: boolean }> { const taken = await this.on(name).takeNow(); return { ...this.statusOf(name)!, taken }; }

  async resolve(name: string, { keep, openAnyway, agree }: ResolveRequest): Promise<ProfileSyncStatus> {
    const synced = this.on(name);
    if (!keep && !openAnyway && !agree) throw usage(`Say what to do with ${name}: keep a version (here, there, or its id), open it anyway, or agree to use it on this computer. Nothing was changed.`);
    if (agree) await synced.agree((await hostOf(this.s, name, () => undefined).browser()).version);
    if (openAnyway) await synced.openAnyway();
    if (keep) await synced.decide(keep);
    await synced.catchUp();
    return this.statusOf(name)!;
  }

  /** Looks at the storage now, for a person who has the status open. */
  async refresh(name?: string): Promise<void> {
    await Promise.all((name ? [name] : this.names()).map(async item => { try { const synced = this.of(item); if (synced && !synced.busy) await this.attend(item, synced); } catch { /* the status says it */ } }));
  }
}
