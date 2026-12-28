import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProfileOptions } from '../../src/core/options.js';
import type { SecretStore } from '../../src/core/secrets/SecretStore.js';
import type { JarCookie, JarPort, SyncStorage } from '../../src/core/syncPorts.js';
import type { HostOsFamily } from '../../src/core/personaSpec.js';
import { SyncedProfile, type SyncEvent } from '../../src/sync/profile.js';
import { readState, writeState } from '../../src/sync/state.js';
import { Vault } from '../../src/sync/vault.js';
import { fakeSecretStore } from './secretStores.js';

export const PASSPHRASE = 'correct horse battery';
const SYSTEMS: Record<string, HostOsFamily> = { win32: 'windows', darwin: 'macos', linux: 'linux' };
let ids = 0;
/** Deriving a key takes half a second, and these tests start hundreds of computers with the same one. */
const vaults = new WeakMap<SyncStorage, Vault>();
export const vaultOf = (storage: SyncStorage, passphrase = PASSPHRASE): Vault => { let vault = vaults.get(storage); if (!vault) vaults.set(storage, vault = new Vault(storage, passphrase)); return vault; };

export const cookie = (name: string, value: string, more: Partial<JarCookie> = {}): JarCookie => ({ name, value, domain: '.shop.example', path: '/', expires: Math.floor(Date.now() / 1000) + 86_400, session: false, secure: true, httpOnly: true, ...more });

/** A computer with one synced profile and a browser that is only files and a list of cookies. */
export class FakeComputer {
  readonly dir: string; readonly browserDir: string; readonly events: SyncEvent[] = [];
  readonly profile: SyncedProfile;
  readonly store: SecretStore;
  options: ProfileOptions = {}; group?: string;
  version = '159.0.0.0';
  /** The cookies of the running browser, or those its files hold. */
  jar: JarCookie[] = [];
  running = false;
  /** What the browser's own record says of an end that no Waymark saw. */
  recorded = false;

  constructor(readonly name: string, root: string, storage: SyncStorage, { os = 'linux', passphrase = PASSPHRASE, sleep, id }: { os?: string; passphrase?: string; sleep?: (ms: number) => Promise<void>; id?: string } = {}) {
    this.dir = join(root, name, 'profile'); this.browserDir = join(this.dir, 'engine-chrome', 'Default');
    mkdirSync(this.dir, { recursive: true });
    this.store = fakeSecretStore(join(root, name, 'data'), join(root, name, 'keys')).store;
    if (!readState(this.dir)) writeState(this.dir, { version: 1, place: 'one', folder: 'engine-chrome', engine: 'chrome' });
    const vault = passphrase === PASSPHRASE ? vaultOf(storage) : new Vault(storage, passphrase);
    this.profile = new SyncedProfile('shop', {
      dir: this.dir, store: this.store, system: SYSTEMS[os], options: () => this.options, group: () => this.group,
      saveSettings: (options, group) => { this.options = options; this.group = group; },
      browser: async () => ({ engine: 'chrome', folder: 'engine-chrome', version: this.version }),
      closedJar: async () => this.jar.filter(item => !item.session), endedCleanly: () => this.recorded, forgetCookies: () => undefined, inUse: () => this.running, changed: event => { this.events.push(event); }
    }, vault, { storage, me: { id: id ?? (++ids).toString(16).padStart(12, '0'), name, os }, sleep });
  }

  private readonly port: JarPort = { read: async () => structuredClone(this.jar), replace: async cookies => { this.jar = structuredClone(cookies); return { refused: [] }; } };

  async open(): Promise<void> {
    await this.profile.before({ profile: 'shop', engine: 'chrome', userDir: join(this.dir, 'engine-chrome'), executablePath: '/chrome', version: this.version });
    this.running = true;
    await this.profile.opened(this.port);
  }
  async close(): Promise<void> { await this.profile.closing(this.port); this.running = false; await this.profile.closed(true); }
  /** Its process is gone from one moment to the next. */
  async kill(): Promise<void> { this.running = false; await this.profile.closed(false); }

  write(file: string, content: string | Buffer): void { const path = join(this.browserDir, ...file.split('/')); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content); }
  /** What sites have stored, and the cookies: the same on two computers that are up to date. */
  content(): Record<string, string> {
    const found: Record<string, string> = { cookies: JSON.stringify(this.jarNow().map(item => Object.entries(item).sort())) };
    for (const folder of ['Local Storage', 'IndexedDB']) {
      const at = join(this.browserDir, folder);
      if (existsSync(at)) for (const name of readdirSync(at, { recursive: true, encoding: 'utf8' })) if (statSync(join(at, name)).isFile()) found[`${folder}/${name.replaceAll('\\', '/')}`] = readFileSync(join(at, name)).toString('base64');
    }
    return found;
  }
  jarNow(): JarCookie[] { return [...this.jar].sort((a, b) => (a.name < b.name ? -1 : 1)); }
}
