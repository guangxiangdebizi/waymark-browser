import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, relative } from 'node:path';
import { freshnessOf, parseCapabilityAnswer, parseEngineVersion, type EngineFamily, type EngineFreshness, type EngineHost, type EngineProbe, type EngineProviderDescriptor } from '../../core/engineProvider.js';
import { BUILTIN_ENGINES } from './providers/builtin.js';

/**
 * One place that knows the installed engines (#99): where each is, what version it is and what it can do. A probe runs
 * once per file identity (device, inode, mode, size, modification time in ns) and is asked again only when the file
 * changes, as after a browser update. Before this, discovery was repeated in ExternalEngines, stealthChromium,
 * NonChromiumEngines and runtimeHelpers, and Gecko engines were given a fixed Firefox version.
 */

export type ProbeRunner = (exe: string, args: string[]) => Promise<string>;

/** Probing runs the program too. A supplied executable must carry its trust check into discovery. */
export interface RegisteredEngine extends EngineProviderDescriptor {
  readonly integrity?: { readonly path: string; readonly sha256: string; verify(exe: string): Promise<string> };
}

export interface EngineRegistryDeps {
  host?: () => EngineHost;
  exists?: (path: string) => boolean;
  run?: ProbeRunner;
  identity?: (path: string) => string | undefined;
  listDir?: (path: string) => string[];
}

/** What `waymark doctor` and the profile listing say about one engine. Never a path of the user's files beyond the binary. */
export interface EngineReport {
  id: string;
  label: string;
  family: EngineFamily;
  executablePath?: string;
  version?: string;
  /** Chromium family only: two or more majors behind the local stable Chrome is stale. */
  freshness?: EngineFreshness;
  capabilities?: string[];
}

const run: ProbeRunner = (exe, args) => new Promise((resolve, reject) => {
  execFile(exe, args, { timeout: 5000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
});

/** An inexpensive invalidation hint, never proof of file contents. */
export function fileIdentity(path: string): string | undefined {
  try { const s = statSync(path, { bigint: true }); return [s.dev, s.ino, s.mode, s.size, s.mtimeNs].join(':'); } catch { return undefined; }
}

/** Names may differ across a junction or hard link; the pin follows the file. */
export function sameExecutable(a: string, b: string): boolean {
  if (!relative(a, b)) return true;
  try {
    const first = statSync(a, { bigint: true }), second = statSync(b, { bigint: true });
    return first.ino !== 0n && first.ino === second.ino && first.dev === second.dev;
  } catch { return false; }
}

const defaultHost = (): EngineHost => ({ platform: process.platform, env: process.env, home: homedir() });

export class EngineProviderRegistry {
  private readonly providers = new Map<string, RegisteredEngine>();
  private readonly probes = new Map<string, { identity: string; probe: Promise<EngineProbe> }>();
  private generation = 0;
  private latest?: EngineReport[];
  private latestAt = 0;
  private refreshing?: Promise<EngineReport[]>;
  /** Probe cache use, for tests and diagnostics. */
  readonly stats = { hits: 0, misses: 0 };

  constructor(descriptors: readonly RegisteredEngine[], private readonly deps: EngineRegistryDeps = {}) {
    for (const descriptor of descriptors) this.register(descriptor);
  }

  register(descriptor: RegisteredEngine): void {
    this.providers.set(descriptor.id, descriptor);
    this.generation++;
    this.probes.clear();
    this.latest = undefined;
  }
  get(id: string): RegisteredEngine | undefined { return this.providers.get(id); }
  list(): RegisteredEngine[] { return [...this.providers.values()]; }

  /** The first installed executable of an engine; `configured` is tried first where the engine takes a configured path. */
  detect(id: string, configured?: string): string | undefined {
    const exists = this.deps.exists ?? existsSync;
    return this.providers.get(id)?.candidates((this.deps.host ?? defaultHost)(), configured).find(path => Boolean(path) && exists(path));
  }

  /** Version and capabilities of one executable, cached until the file changes. */
  probe(id: string, exe: string): Promise<EngineProbe> {
    const descriptor = this.providers.get(id);
    if (!descriptor) return Promise.reject(new Error(`No engine provider "${id}"`));
    const identity = (this.deps.identity ?? fileIdentity)(exe), key = `${id}\u0000${exe}`;
    const cached = this.probes.get(key);
    if (cached && identity && cached.identity === identity) {
      this.stats.hits++;
      return this.checkedPath(descriptor, exe).then(() => cached.probe);
    }
    this.stats.misses++;
    const probe = this.runProbe(descriptor, exe);
    if (identity) {
      this.probes.set(key, { identity, probe });
      probe.catch(() => { if (this.probes.get(key)?.probe === probe) this.probes.delete(key); });
    }
    return probe;
  }

  private async checkedPath(descriptor: RegisteredEngine, exe: string): Promise<string> {
    // A built-in provider can also discover the same executable via a configured path.
    const owner = descriptor.userSupplied ? descriptor : this.list().find(item => item.userSupplied && item.integrity && sameExecutable(item.integrity.path, exe));
    if (!owner) return exe;
    const pin = owner.integrity;
    if (!pin) throw new Error('A supplied engine needs an executable pin before probing.');
    const path = await pin.verify(owner === descriptor ? exe : pin.path);
    if (this.get(owner.id) !== owner) throw new Error('Engine registration changed during verification.');
    return path;
  }

  private async executeProbe(descriptor: RegisteredEngine, exe: string, args: string[]): Promise<string> {
    const path = await this.checkedPath(descriptor, exe);
    // Some browsers do not support the requested switch. Integrity failures above must still reject the probe.
    try { return await (this.deps.run ?? run)(path, args); } catch { return ''; }
  }

  private async runProbe(descriptor: RegisteredEngine, exe: string): Promise<EngineProbe> {
    const found: EngineProbe = { ...await this.readVersion(descriptor, exe), capabilities: [...descriptor.builtin], flags: {} };
    if (!descriptor.probeArgs) return found;
    const answer = await this.executeProbe(descriptor, exe, descriptor.probeArgs);
    const asked = parseCapabilityAnswer(answer);
    if (!found.version) Object.assign(found, parseEngineVersion(answer));
    for (const name of asked.capabilities) if (!found.capabilities.includes(name)) found.capabilities.push(name);
    Object.assign(found.flags, asked.flags);
    return found;
  }

  /** Chromium on Windows prints nothing for --version; its files sit in a folder named after the version instead. */
  private async readVersion(descriptor: RegisteredEngine, exe: string): Promise<{ version?: string; major?: number }> {
    const host = (this.deps.host ?? defaultHost)();
    if (descriptor.version === 'folder-on-windows' && host.platform === 'win32') {
      await this.checkedPath(descriptor, exe);
      let names: string[] = [];
      try { names = (this.deps.listDir ?? readdirSync)(dirname(exe)); } catch { /* unreadable: unknown version */ }
      const versions = names.map(name => /^(\d+\.\d+\.\d+\.\d+)(?:\.manifest)?$/.exec(name)?.[1]).filter((name): name is string => Boolean(name));
      const newest = versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
      return newest ? parseEngineVersion(newest) : {};
    }
    return parseEngineVersion(await this.executeProbe(descriptor, exe, ['--version']));
  }

  /** Every engine with its version and, for the Chromium family, its freshness against the local stable Chrome. */
  async report(configured?: string): Promise<EngineReport[]> {
    const generation = this.generation;
    const rows: Array<EngineReport & { major?: number }> = [];
    for (const descriptor of this.providers.values()) {
      const executablePath = this.detect(descriptor.id, descriptor.id === 'chromium' ? configured : undefined);
      const row: EngineReport & { major?: number } = { id: descriptor.id, label: descriptor.label, family: descriptor.family };
      if (executablePath) {
        const probe = await this.probe(descriptor.id, executablePath).catch(() => undefined);
        if (probe) Object.assign(row, { executablePath, ...(probe.version ? { version: probe.version, major: probe.major } : {}), ...(probe.capabilities.length ? { capabilities: probe.capabilities } : {}) });
      }
      rows.push(row);
    }
    if (generation !== this.generation) return this.report(configured);
    const stable = rows.find(row => row.id === 'chrome')?.major;
    this.latestAt = Date.now();
    this.latest = rows.map(({ major, ...row }) => row.family === 'chromium' && row.executablePath ? { ...row, freshness: freshnessOf(major, stable) } : row);
    return this.latest;
  }

  /** The last report without waiting; starts a new one in the background when there is none or it is old (for /health). */
  cachedReport(configured?: string, maxAgeMs = 10 * 60_000): EngineReport[] | undefined {
    if ((!this.latest || Date.now() - this.latestAt > maxAgeMs) && !this.refreshing) this.refreshing = this.report(configured).finally(() => { this.refreshing = undefined; });
    this.refreshing?.catch(() => undefined);
    return this.latest;
  }

  /** The major of the local stable Chrome from the last report, if one has been made. */
  stableMajor(): number | undefined {
    return parseEngineVersion(this.latest?.find(row => row.id === 'chrome')?.version ?? '').major;
  }
}

export const engineRegistry = new EngineProviderRegistry(BUILTIN_ENGINES);

/** The freshness of an engine whose Chromium version is known (from DevTools), against the local stable Chrome. */
export function engineFreshness(engineChrome: string | undefined, stableMajor = engineRegistry.stableMajor()): EngineFreshness {
  return freshnessOf(parseEngineVersion(engineChrome ?? '').major, stableMajor);
}
