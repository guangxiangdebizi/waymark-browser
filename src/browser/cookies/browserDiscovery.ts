import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';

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
}

const j = (...parts: string[]) => parts.join('/').replace(/\\/g, '/');
interface Root { browser: string; display: string; dir: string }

function chromiumRoots(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): Root[] {
  const la = (env.LOCALAPPDATA ?? j(home, 'AppData/Local')).replace(/\\/g, '/');
  if (platform === 'win32') return [
    { browser: 'chrome', display: 'Google Chrome', dir: j(la, 'Google/Chrome/User Data') },
    { browser: 'edge', display: 'Microsoft Edge', dir: j(la, 'Microsoft/Edge/User Data') },
    { browser: 'brave', display: 'Brave', dir: j(la, 'BraveSoftware/Brave-Browser/User Data') },
    { browser: 'vivaldi', display: 'Vivaldi', dir: j(la, 'Vivaldi/User Data') },
    { browser: 'browseros', display: 'BrowserOS', dir: j(la, 'BrowserOS/User Data') },
    { browser: 'arc', display: 'Arc', dir: j(la, 'Packages/TheBrowserCompany.Arc/LocalCache/Local/Arc/User Data') },
  ];
  if (platform === 'darwin') { const s = j(home, 'Library/Application Support'); return [
    { browser: 'chrome', display: 'Google Chrome', dir: j(s, 'Google/Chrome') },
    { browser: 'edge', display: 'Microsoft Edge', dir: j(s, 'Microsoft Edge') },
    { browser: 'brave', display: 'Brave', dir: j(s, 'BraveSoftware/Brave-Browser') },
    { browser: 'vivaldi', display: 'Vivaldi', dir: j(s, 'Vivaldi') },
    { browser: 'arc', display: 'Arc', dir: j(s, 'Arc/User Data') },
    { browser: 'browseros', display: 'BrowserOS', dir: j(s, 'BrowserOS') },
  ]; }
  const c = j(home, '.config'); return [
    { browser: 'chrome', display: 'Google Chrome', dir: j(c, 'google-chrome') },
    { browser: 'chromium', display: 'Chromium', dir: j(c, 'chromium') },
    { browser: 'edge', display: 'Microsoft Edge', dir: j(c, 'microsoft-edge') },
    { browser: 'brave', display: 'Brave', dir: j(c, 'BraveSoftware/Brave-Browser') },
    { browser: 'vivaldi', display: 'Vivaldi', dir: j(c, 'vivaldi') },
    { browser: 'browseros', display: 'BrowserOS', dir: j(c, 'BrowserOS') },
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

function scanChromium(root: Root, deps: Required<Pick<DiscoveryDeps, 'platform' | 'exists' | 'readText' | 'readdir'>> & DiscoveryDeps): DiscoveredSource[] {
  const { exists, readText, readdir, platform } = deps;
  if (!exists(root.dir)) return [];
  const { enc, localState } = chromiumEncryption(platform, root.dir, readText, exists);
  const live = deps.probeCdp?.(root.dir);
  const mcp = root.browser === 'browseros' ? deps.probeMcp?.(root.browser) : undefined;
  const lockHeld = ['SingletonLock', 'lockfile', 'SingletonSocket'].some(name => exists(j(root.dir, name)));
  const names = ['Default', ...readdir(root.dir).filter(d => /^Profile \d+$/.test(d) || d === 'Guest Profile')];
  const out: DiscoveredSource[] = [];
  for (const profile of [...new Set(names)]) {
    const cookieDb = cookieDbIn(j(root.dir, profile), exists);
    if (!cookieDb) continue;
    out.push({
      browser: root.browser, profile, displayName: `${root.display} — ${profile}`, family: 'chromium',
      channel: mcp ? 'browseros-mcp' : live ? 'cdp' : 'sqlite', encryption: enc,
      locked: lockHeld || Boolean(live), ...(mcp ?? live ? { liveEndpoint: mcp ?? live } : {}), cookieDb, ...(localState ? { localState } : {})
    });
  }
  return out;
}

function scanFirefox(dir: string, deps: Required<Pick<DiscoveryDeps, 'exists' | 'readdir'>>): DiscoveredSource[] {
  if (!deps.exists(dir)) return [];
  const out: DiscoveredSource[] = [];
  for (const profile of deps.readdir(dir)) {
    const cookieDb = j(dir, profile, 'cookies.sqlite');
    if (!deps.exists(cookieDb)) continue;
    out.push({
      browser: 'firefox', profile, displayName: `Firefox — ${profile}`, family: 'firefox',
      channel: 'sqlite', encryption: 'firefox', locked: ['lock', 'parent.lock', '.parentlock'].some(n => deps.exists(j(dir, profile, n))), cookieDb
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
    probeCdp: options.probeCdp, probeMcp: options.probeMcp,
  };
  const found: DiscoveredSource[] = [];
  for (const root of chromiumRoots(deps.platform, deps.env, deps.home)) found.push(...scanChromium(root, deps));
  found.push(...scanFirefox(firefoxRoot(deps.platform, deps.env, deps.home), deps));
  return found;
}

/** The agent-facing view: drops the on-disk paths and the internal family tag. */
export function publicSource(source: DiscoveredSource): BrowserSource {
  const { cookieDb: _db, localState: _ls, family: _f, ...rest } = source;
  return rest;
}

/** Default live-port probe: read a chromium user-data dir's DevToolsActivePort file if remote debugging is on. */
export function readDevToolsPort(userDataDir: string, exists: (p: string) => boolean = existsSync, readText: (p: string) => string = p => readFileSync(p, 'utf8')): string | undefined {
  const file = j(userDataDir, 'DevToolsActivePort');
  if (!exists(file)) return undefined;
  const port = readText(file).split('\n')[0]?.trim();
  return /^\d+$/.test(port ?? '') ? `http://127.0.0.1:${port}` : undefined;
}
