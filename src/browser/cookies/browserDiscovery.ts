import { closeSync, existsSync, openSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir, hostname } from 'node:os';

/**
 * Finds the cookie stores of the browsers installed for this user, across Windows, macOS and Linux (#8). Reports only
 * metadata — never a cookie value or key. Every filesystem, environment and liveness probe is injectable so the scan
 * can be unit-tested deterministically without a real browser or OS.
 */

export type CookieChannel = 'cdp' | 'browseros-mcp' | 'sqlite';
export type CookieEncryption = 'v10' | 'v20' | 'keychain' | 'secret-service' | 'firefox' | 'plain';

/** The agent-facing description of one discovered browser profile. */
export interface BrowserSource {
  browser: string;
  profile: string;
  displayName: string;
  channel: CookieChannel;
  encryption: CookieEncryption;
  locked: boolean;
  liveEndpoint?: string;
}

/** A source plus the on-disk paths the extractor needs; the paths are stripped before anything reaches the agent. */
export interface DiscoveredSource extends BrowserSource {
  family: 'chromium' | 'firefox';
  cookieDb: string;
  /** The folder of this profile, and the one of the browser that it lies in. */
  profileDir: string;
  userDataDir: string;
  localState?: string;
}

export interface DiscoveryDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
  readdir?: (path: string) => string[];
  /** Returns an http DevTools endpoint if a live remote-debugging port is advertised for this user-data dir. */
  probeCdp?: (userDataDir: string) => string | undefined;
  /** Returns a BrowserOS MCP endpoint (e.g. http://127.0.0.1:9010/mcp) if one answers. */
  probeMcp?: (browser: string) => string | undefined;
  /** Whether a browser holds this user-data dir now; a lock a crashed browser left behind is not held (#87). */
  lockHeld?: (userDataDir: string) => boolean;
  /** The same for the folder of a Firefox profile. */
  firefoxLockHeld?: (profileDir: string) => boolean;
}

const j = (...parts: string[]) => parts.join('/').replace(/\\/g, '/');
/** `browseros`: a BrowserOS build, which may declare its DevTools port in ~/.browseros/config.json (#87). */
interface Root { browser: string; display: string; dir: string; browseros?: boolean }

function chromiumRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): Root[] {
  const la = (env.LOCALAPPDATA ?? j(home, 'AppData/Local')).replace(/\\/g, '/');
  if (platform === 'win32') return [
    { browser: 'chrome', display: 'Google Chrome', dir: j(la, 'Google/Chrome/User Data') },
    { browser: 'edge', display: 'Microsoft Edge', dir: j(la, 'Microsoft/Edge/User Data') },
    { browser: 'brave', display: 'Brave', dir: j(la, 'BraveSoftware/Brave-Browser/User Data') },
    { browser: 'vivaldi', display: 'Vivaldi', dir: j(la, 'Vivaldi/User Data') },
    { browser: 'browseros', display: 'BrowserOS', dir: j(la, 'BrowserOS/User Data'), browseros: true },
    // BrowserOS Neo ships as BrowserClaw, with its own user-data folder (#87).
    { browser: 'browserclaw', display: 'BrowserClaw', dir: j(la, 'BrowserClaw/User Data'), browseros: true },
    { browser: 'arc', display: 'Arc', dir: j(la, 'Packages/TheBrowserCompany.Arc/LocalCache/Local/Arc/User Data') },
  ];
  if (platform === 'darwin') { const s = j(home, 'Library/Application Support'); return [
    { browser: 'chrome', display: 'Google Chrome', dir: j(s, 'Google/Chrome') },
    { browser: 'edge', display: 'Microsoft Edge', dir: j(s, 'Microsoft Edge') },
    { browser: 'brave', display: 'Brave', dir: j(s, 'BraveSoftware/Brave-Browser') },
    { browser: 'vivaldi', display: 'Vivaldi', dir: j(s, 'Vivaldi') },
    { browser: 'arc', display: 'Arc', dir: j(s, 'Arc/User Data') },
    { browser: 'browseros', display: 'BrowserOS', dir: j(s, 'BrowserOS'), browseros: true },
  ]; }
  const c = j(home, '.config'); return [
    { browser: 'chrome', display: 'Google Chrome', dir: j(c, 'google-chrome') },
    { browser: 'chromium', display: 'Chromium', dir: j(c, 'chromium') },
    { browser: 'edge', display: 'Microsoft Edge', dir: j(c, 'microsoft-edge') },
    { browser: 'brave', display: 'Brave', dir: j(c, 'BraveSoftware/Brave-Browser') },
    { browser: 'vivaldi', display: 'Vivaldi', dir: j(c, 'vivaldi') },
    { browser: 'browseros', display: 'BrowserOS', dir: j(c, 'BrowserOS'), browseros: true },
  ];
}

function firefoxRoot(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') return j((env.APPDATA ?? j(home, 'AppData/Roaming')).replace(/\\/g, '/'), 'Mozilla/Firefox/Profiles');
  if (platform === 'darwin') return j(home, 'Library/Application Support/Firefox/Profiles');
  return j(home, '.mozilla/firefox');
}

function chromiumEncryption(platform: NodeJS.Platform, userDataDir: string, readText: (p: string) => string, exists: (p: string) => boolean): { enc: CookieEncryption; localState?: string } {
  if (platform === 'darwin') return { enc: 'keychain' };
  if (platform !== 'win32') return { enc: 'secret-service' };
  const localState = j(userDataDir, 'Local State');
  if (!exists(localState)) return { enc: 'v10', localState };
  try {
    const osCrypt = (JSON.parse(readText(localState)).os_crypt ?? {}) as { app_bound_encrypted_key?: string };
    return { enc: osCrypt.app_bound_encrypted_key ? 'v20' : 'v10', localState };
  } catch { return { enc: 'v10', localState }; }
}

/** A chromium profile dir holds cookies at Network/Cookies (current) or Cookies (legacy). */
function cookieDbIn(dir: string, exists: (p: string) => boolean): string | undefined {
  for (const rel of ['Network/Cookies', 'Cookies']) if (exists(j(dir, rel))) return j(dir, rel);
  return undefined;
}

type ScanDeps = Required<Pick<DiscoveryDeps, 'platform' | 'exists' | 'readText' | 'readdir' | 'home' | 'lockHeld'>> & DiscoveryDeps;

function scanChromium(root: Root, deps: ScanDeps): DiscoveredSource[] {
  const { exists, readText, readdir, platform } = deps;
  if (!exists(root.dir)) return [];
  const { enc, localState } = chromiumEncryption(platform, root.dir, readText, exists);
  const lockHeld = deps.lockHeld(root.dir);
  // A running BrowserOS-family browser may say where its DevTools listen only in its own config (#87).
  const live = deps.probeCdp?.(root.dir) ?? (root.browseros && lockHeld ? browserOsDeclaredCdp(deps.home, exists, readText) : undefined);
  const mcp = root.browser === 'browseros' ? deps.probeMcp?.(root.browser) : undefined;
  const names = ['Default', ...readdir(root.dir).filter(d => /^Profile \d+$/.test(d) || d === 'Guest Profile')];
  const out: DiscoveredSource[] = [];
  for (const profile of [...new Set(names)]) {
    const cookieDb = cookieDbIn(j(root.dir, profile), exists);
    if (!cookieDb) continue;
    out.push({
      browser: root.browser, profile, displayName: `${root.display} — ${profile}`, family: 'chromium',
      channel: mcp ? 'browseros-mcp' : live ? 'cdp' : 'sqlite', encryption: enc,
      locked: lockHeld || Boolean(live), ...(mcp ?? live ? { liveEndpoint: mcp ?? live } : {}), cookieDb, profileDir: j(root.dir, profile), userDataDir: root.dir, ...(localState ? { localState } : {})
    });
  }
  return out;
}

function scanFirefox(dir: string, deps: Required<Pick<DiscoveryDeps, 'exists' | 'readdir' | 'firefoxLockHeld'>>): DiscoveredSource[] {
  if (!deps.exists(dir)) return [];
  const out: DiscoveredSource[] = [];
  for (const profile of deps.readdir(dir)) {
    const cookieDb = j(dir, profile, 'cookies.sqlite');
    if (!deps.exists(cookieDb)) continue;
    out.push({
      browser: 'firefox', profile, displayName: `Firefox — ${profile}`, family: 'firefox',
      channel: 'sqlite', encryption: 'firefox', locked: deps.firefoxLockHeld(j(dir, profile)), cookieDb, profileDir: j(dir, profile), userDataDir: j(dir, profile)
    });
  }
  return out;
}

/** Discover every browser cookie store for this user. Chromium (Chrome/Edge/Brave/Arc/Vivaldi/BrowserOS) and Firefox. */
export function discoverSources(options: DiscoveryDeps = {}): DiscoveredSource[] {
  const deps = {
    platform: options.platform ?? process.platform,
    env: options.env ?? process.env,
    home: options.home ?? homedir(),
    exists: options.exists ?? existsSync,
    readText: options.readText ?? ((p: string) => readFileSync(p, 'utf8')),
    readdir: options.readdir ?? ((p: string) => { try { return readdirSync(p); } catch { return []; } }),
    probeMcp: options.probeMcp,
  };
  // Without an injected probe, a browser started with remote debugging is found by the DevToolsActivePort file it writes.
  const probeCdp = options.probeCdp ?? (options.exists ? undefined : (dir: string) => readDevToolsPort(dir, deps.exists, deps.readText));
  const lockHeld = options.lockHeld ?? (options.exists ? (dir: string) => LOCK_FILES.some(name => deps.exists(j(dir, name))) : (dir: string) => chromiumLockHeld(dir, deps.platform));
  const scan = { ...deps, probeCdp, lockHeld };
  const found: DiscoveredSource[] = [];
  for (const root of chromiumRoots(deps.platform, deps.env, deps.home)) found.push(...scanChromium(root, scan));
  const firefoxHeld = options.firefoxLockHeld ?? (options.exists ? (dir: string) => ['lock', 'parent.lock'].some(name => deps.exists(j(dir, name))) : (dir: string) => firefoxLockHeld(dir, deps.platform));
  found.push(...scanFirefox(firefoxRoot(deps.platform, deps.env, deps.home), { ...deps, firefoxLockHeld: firefoxHeld }));
  return found;
}

/** The agent-facing view: drops the on-disk paths and the internal family tag. */
export function publicSource(source: DiscoveredSource): BrowserSource {
  const { cookieDb: _db, localState: _ls, family: _f, profileDir: _p, userDataDir: _u, ...rest } = source;
  return rest;
}

const LOCK_FILES = ['SingletonLock', 'lockfile', 'SingletonSocket'];

/**
 * Whether a Chromium browser holds `dir` now (#87). On Linux and macOS SingletonLock is a link to "host-pid": held while
 * that process lives on this host. On Windows `lockfile` stays after a crash; it is held while it cannot be opened.
 */
export function chromiumLockHeld(dir: string, platform: NodeJS.Platform = process.platform, deps: { readLink?: (path: string) => string; alive?: (pid: number) => boolean; open?: (path: string) => void; exists?: (path: string) => boolean; host?: string } = {}): boolean {
  const exists = deps.exists ?? existsSync;
  if (platform === 'win32') {
    const file = j(dir, 'lockfile');
    if (!exists(file)) return false;
    return heldOpen(file, deps.open);
  }
  let target: string;
  try { target = (deps.readLink ?? readlinkSync)(j(dir, 'SingletonLock')); } catch { return false; }
  const match = /^(.*)-(\d+)$/.exec(target);
  if (!match) return true; // a lock in a form we do not know: say held rather than read a store in use
  if (match[1] !== (deps.host ?? hostname())) return true; // another machine's browser on a shared folder
  return (deps.alive ?? processAlive)(Number(match[2]));
}

/**
 * The same for a Firefox profile. On Windows parent.lock cannot be opened while Firefox runs. Elsewhere `lock` is a link
 * to "address:+pid"; .parentlock stays there after every run and says nothing.
 */
export function firefoxLockHeld(dir: string, platform: NodeJS.Platform = process.platform, deps: { readLink?: (path: string) => string; alive?: (pid: number) => boolean; open?: (path: string) => void } = {}): boolean {
  if (platform === 'win32') return heldOpen(j(dir, 'parent.lock'), deps.open);
  try { return (deps.alive ?? processAlive)(Number(/:\+?(\d+)$/.exec((deps.readLink ?? readlinkSync)(j(dir, 'lock')))?.[1])); } catch { return false; }
}

function heldOpen(file: string, open = (path: string) => closeSync(openSync(path, 'r+'))): boolean {
  try { open(file); return false; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}
function processAlive(pid: number): boolean {
  if (!pid) return true; // a lock in a form we do not know: say held rather than read a store in use
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * The DevTools endpoint a BrowserOS-family browser declares in ~/.browseros/config.json (BrowserClaw puts its live CDP
 * port there, e.g. 9138). The file's layout is not documented, so any numeric port under a key that names CDP or remote
 * debugging is taken, and only for a browser whose lock is held.
 */
export function browserOsDeclaredCdp(home: string, exists: (p: string) => boolean = existsSync, readText: (p: string) => string = p => readFileSync(p, 'utf8')): string | undefined {
  const file = j(home, '.browseros/config.json');
  if (!exists(file)) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(readText(file)); } catch { return undefined; }
  const found: number[] = [];
  const walk = (value: unknown, path: string[]) => {
    if (found.length || value === null || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const where = [...path, key.toLowerCase()];
      const port = typeof item === 'number' ? item : typeof item === 'string' && /^\d+$/.test(item) ? Number(item) : NaN;
      if (Number.isInteger(port) && port > 1023 && port < 65536 && where.some(part => /cdp|devtools|remote.?debugging/.test(part))) { found.push(port); return; }
      walk(item, where);
    }
  };
  walk(parsed, []);
  return found.length ? `http://127.0.0.1:${found[0]}` : undefined;
}

/** Default live-port probe: read a chromium user-data dir's DevToolsActivePort file if remote debugging is on. */
export function readDevToolsPort(userDataDir: string, exists: (p: string) => boolean = existsSync, readText: (p: string) => string = p => readFileSync(p, 'utf8')): string | undefined {
  const file = j(userDataDir, 'DevToolsActivePort');
  if (!exists(file)) return undefined;
  const port = readText(file).split('\n')[0]?.trim();
  return /^\d+$/.test(port ?? '') ? `http://127.0.0.1:${port}` : undefined;
}
