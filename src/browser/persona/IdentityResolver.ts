import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { PLAIN_SESSION_COOKIES, SESSION_COOKIES } from '../../core/secrets/artifacts.js';
import type { ConcreteEngine } from '../../core/options.js';
import { fromRoot } from '../../core/paths.js';
import type { HostOsFamily } from '../../core/personaSpec.js';
import { checkProfile, identitySettings, profileDataDir, profileSettings, type EngineKind, type PersonaSetting } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { chromeBrandLists, isChromeFullVersion, withChromeVersion } from './engineUa.js';
import { loadOrCreatePersona, peekPersona, personaFile, type DevicePersona } from './PersonaCatalog.js';

/**
 * Issue #15: the one place that decides what identity a profile presents to sites. Engines (Electron, the chrome/edge
 * proxy, camoufox/firefox) only apply the result. The decision of `persona: "auto"` is taken once and kept in
 * persona-mode.json, so a profile's device identity never changes under an account that is already signed in.
 */
export const PERSONA_MODE_FILE = 'persona-mode.json';
export type IdentityMode = 'persona' | 'host';
export type HostReason = 'config-off' | 'legacy-identity';
export type PersonaReason = 'config-on' | 'fresh-profile' | 'legacy-persona' | 'retired';
export interface PersonaModeRecord {
  mode: IdentityMode; decidedAt: string; reason: HostReason | PersonaReason; version: 1;
  /** A `host` whose sites know no other version of Windows or macOS than the one this computer has (#502). The desktop window used to say one version on every computer, and an account without this mark goes on with it. */
  ownSystem?: true;
}
export type EffectiveIdentity =
  | { mode: 'persona'; persona: DevicePersona; reason: PersonaReason }
  | { mode: 'host'; reason: HostReason; ownSystem?: true };

/**
 * Storage an Electron session keeps only after it has browsed: the cookie database (created by the first cookie a site
 * sets), the HTTP cache, IndexedDB, service workers, compacted local storage, and Waymark's session-cookie copy.
 * A fresh session folder has none of these (Chromium creates an empty Local Storage log, Code Cache and Trust Tokens
 * on its own, so those do not count).
 */
const BROWSING_FILES = ['Network/Cookies', 'Cookies', SESSION_COOKIES, PLAIN_SESSION_COOKIES];
const BROWSING_FOLDERS = ['IndexedDB', 'Service Worker', 'Cache/Cache_Data'];

function nonEmptyFile(path: string): boolean { try { return statSync(path).isFile() && statSync(path).size > 0; } catch { return false; } }
function nonEmptyFolder(path: string): boolean { try { return readdirSync(path).length > 0; } catch { return false; } }

/** Whether the Electron session in `sessionDir` has been used to browse (issue #15 legacy-identity rule). */
export function hasBrowsingData(sessionDir: string): boolean {
  if (BROWSING_FILES.some(name => nonEmptyFile(join(sessionDir, name)))) return true;
  if (BROWSING_FOLDERS.some(name => nonEmptyFolder(join(sessionDir, name)))) return true;
  try { return readdirSync(join(sessionDir, 'Local Storage', 'leveldb')).some(name => name.endsWith('.ldb')); } catch { return false; }
}

/** The session inside an engine's own folder: a Chromium user-data dir keeps it in Default, a Gecko profile at its top. */
function engineBrowsed(engineDir: string): boolean {
  return hasBrowsingData(join(engineDir, 'Default')) || nonEmptyFile(join(engineDir, 'cookies.sqlite')) || nonEmptyFolder(join(engineDir, 'storage', 'default'));
}

/**
 * What the profile's sites saw before its first decision. Until 0.17 the desktop app's own tabs showed the host, and
 * every other engine (the engine-chrome, engine-edge, engine-camoufox … folders beside the session) showed the Persona.
 */
export function presentedBefore(dir: string): { host: boolean; persona: boolean } {
  let engines: string[] = [];
  try { engines = readdirSync(dir).filter(name => name.startsWith('engine-')); } catch { /* no folder yet */ }
  return { host: hasBrowsingData(dir), persona: engines.some(name => engineBrowsed(join(dir, name))) };
}

export function readPersonaMode(dir: string): PersonaModeRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(join(dir, PERSONA_MODE_FILE), 'utf8')) as PersonaModeRecord;
    if (record?.version === 1 && (record.mode === 'persona' || record.mode === 'host') && typeof record.reason === 'string') return record;
  } catch { /* not decided yet */ }
  return undefined;
}

function writePersonaMode(dir: string, mode: IdentityMode, reason: PersonaModeRecord['reason'], now: Date, ownSystem = false): PersonaModeRecord {
  const record: PersonaModeRecord = { mode, decidedAt: now.toISOString(), reason, version: 1, ...(ownSystem ? { ownSystem } : {}) };
  mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(join(dir, PERSONA_MODE_FILE), JSON.stringify(record, null, 2));
  return record;
}

/** Whether a profile that is about to show the host has shown its sites nothing yet, or this computer's own version all along. */
function knowsOwnSystem(dir: string, stored: PersonaModeRecord | undefined): boolean {
  if (!stored) { const seen = presentedBefore(dir); return !seen.host && !seen.persona; }
  if (stored.mode === 'host') return stored.ownSystem === true;
  try { return (JSON.parse(readFileSync(personaFile(dir), 'utf8')) as Partial<DevicePersona>).ownSystem === true; } catch { return false; }
}

/**
 * The profile's identity mode. `on` and `off` always win and replace the stored decision (so a later `auto` keeps what
 * the profile showed). `auto` uses the stored decision; the first time it decides by what the profile's sites have
 * already seen (presentedBefore): only the host → `host` (legacy-identity); only the Persona, on another engine →
 * `persona` (legacy-persona); both → the one its configured engine showed (`engine`: the desktop app's own tabs the
 * host, any other engine the Persona); neither → its Persona (fresh-profile).
 * `persist: false` decides the same way and writes nothing (the profiles listing).
 */
export function decidePersonaMode(setting: PersonaSetting, dir: string, options: { persist: boolean; now?: Date; engine?: EngineKind } = { persist: true }): PersonaModeRecord {
  const now = options.now ?? new Date();
  const stored = readPersonaMode(dir);
  const explicit = setting === 'on' ? { mode: 'persona' as const, reason: 'config-on' as const } : setting === 'off' ? { mode: 'host' as const, reason: 'config-off' as const } : undefined;
  if (explicit) {
    if (stored?.mode === explicit.mode && stored.reason === explicit.reason) return stored;
    return options.persist ? writePersonaMode(dir, explicit.mode, explicit.reason, now, explicit.mode === 'host' && knowsOwnSystem(dir, stored)) : { ...explicit, decidedAt: now.toISOString(), version: 1 };
  }
  if (stored) return stored;
  const seen = presentedBefore(dir);
  const otherEngine = options.engine !== undefined && options.engine !== 'electron' && options.engine !== 'auto';
  const decided = seen.persona && (!seen.host || otherEngine) ? { mode: 'persona' as const, reason: 'legacy-persona' as const }
    : seen.host ? { mode: 'host' as const, reason: 'legacy-identity' as const }
    : { mode: 'persona' as const, reason: 'fresh-profile' as const };
  return options.persist ? writePersonaMode(dir, decided.mode, decided.reason, now) : { ...decided, decidedAt: now.toISOString(), version: 1 };
}

/** `profiles --retire`: a new Persona is a deliberate change of identity, so the profile presents it from now on. */
export function resetPersonaMode(dir: string, now = new Date()): PersonaModeRecord {
  return writePersonaMode(dir, 'persona', 'retired', now);
}

/**
 * The persona as the engine that renders it must present it: User-Agent, UA-CH brands, full version list and the Chrome
 * version fields follow the engine's real Chromium version. Nothing is written to disk.
 *
 * `itself`: a window on the system the persona was made for. Chrome then says word for word what the persona would, and
 * nothing is overridden: a User-Agent that is stands in another place in the request for a worker's script (#316).
 */
export function bindPersonaToEngine(persona: DevicePersona, chromeFullVersion: string | undefined, engine?: ConcreteEngine, itself = false): DevicePersona {
  if (!isChromeFullVersion(chromeFullVersion)) return persona;
  const major = chromeFullVersion.split('.')[0];
  // Edge says it is Edge in shared and service workers and in the requests they make, whatever a page is told (#144).
  const edge = engine === 'edge' && Boolean(persona.gpu);
  if ((edge || engine === 'chrome' && itself) && !persona.allowCrossOs && !persona.phone) {
    return {
      ...persona, engineOwnsUa: true, chromeMajor: major, chromeFullVersion,
      userAgent: `${withChromeVersion(persona.userAgent, chromeFullVersion)}${edge ? ` Edg/${major}.0.0.0` : ''}`, ...chromeBrandLists(chromeFullVersion, edge ? 'Microsoft Edge' : 'Google Chrome')
    };
  }
  return {
    ...persona,
    chromeMajor: major,
    chromeFullVersion,
    userAgent: withChromeVersion(persona.userAgent, chromeFullVersion),
    ...chromeBrandLists(chromeFullVersion)
  };
}

/** Where a profile keeps persona.json and persona-mode.json: honors profilesRoot for named profiles (#15, #42). */
export function identityDir(config: AppConfig, profile: string): string {
  return profileDataDir(config, profile);
}

/**
 * The identity a profile presents. `persist: false` (the profiles listing) reads and decides without writing anything;
 * `engineChrome` binds the persona's Chrome version to the engine's.
 */
export function prepareIdentityMode(config: AppConfig, name: string, persist = true) {
  const declared = profileSettings(config);
  return decidePersonaMode(identitySettings(config, name).persona, identityDir(config, name), {
    persist, engine: declared.profiles.get(name)?.engine ?? declared.defaultEngine
  });
}

export interface ResolveIdentityRequest {
  engineChrome?: string;
  birthChrome?: string;
  /** What a profile without a stored persona gets, in place of a new draw. */
  born?: DevicePersona;
  persist?: boolean;
  hostPlatform?: NodeJS.Platform;
  personaOs?: HostOsFamily;
  allowCrossOs?: boolean;
}

export function profileCrossOsOptions(config: AppConfig, name: string): { personaOs?: HostOsFamily; allowCrossOs?: boolean } {
  const raw = config.profiles?.[name] ?? config.browser;
  const osVal = raw?.personaOs;
  const personaOs: HostOsFamily | undefined = osVal === 'windows' || osVal === 'macos' || osVal === 'linux' ? osVal : undefined;
  const allowCrossOs = typeof raw?.allowCrossOs === 'boolean' ? raw.allowCrossOs : undefined;
  return { ...(personaOs ? { personaOs } : {}), ...(allowCrossOs !== undefined ? { allowCrossOs } : {}) };
}

export function resolveIdentity(config: AppConfig, profile: string, request: ResolveIdentityRequest = {}): EffectiveIdentity {
  const name = checkProfile(config, profile);
  const dir = identityDir(config, name);
  const persist = request.persist !== false;
  const settings = identitySettings(config, name);
  const record = prepareIdentityMode(config, name, persist);
  if (record.mode === 'host') return { mode: 'host', reason: record.reason === 'config-off' ? 'config-off' : 'legacy-identity', ...(record.ownSystem ? { ownSystem: true } : {}) };
  // A new persona is born in the country its profile names (geo: "<CC>"); the other settings align it at launch.
  const region = /^[A-Z]{2}$/.test(settings.geo) ? settings.geo : undefined;
  const profilesRoot = config.browser.profilesRoot ? fromRoot(config.browser.profilesRoot) : join(fromRoot(config.browser.userDataDir), 'profiles');
  const cross = profileCrossOsOptions(config, name);
  const buildOpts = {
    region,
    profilesRoot,
    seeded: profileSettings(config).profiles.get(name)?.device?.seed,
    hostPlatform: request.hostPlatform,
    personaOs: request.personaOs ?? cross.personaOs,
    allowCrossOs: request.allowCrossOs ?? cross.allowCrossOs
  };
  const stored = persist
    ? loadOrCreatePersona(name, dir, { ...buildOpts, born: request.born, chromeVersion: request.birthChrome ?? request.engineChrome })
    : peekPersona(name, dir, buildOpts);
  const reason: PersonaReason = record.reason === 'config-on' || record.reason === 'retired' || record.reason === 'legacy-persona' ? record.reason : 'fresh-profile';
  return { mode: 'persona', persona: bindPersonaToEngine(stored, request.engineChrome), reason };
}

/** Whether a profile already has a persona-mode decision on disk. */
export function hasPersonaMode(dir: string): boolean { return existsSync(join(dir, PERSONA_MODE_FILE)); }
