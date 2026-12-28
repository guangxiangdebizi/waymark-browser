import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';
import { PLAIN_SESSION_COOKIES, SESSION_COOKIES } from './secrets/artifacts.js';

/**
 * L0 pure helpers for Issue #90 (default real Chrome desktop engine):
 * - Identify Waymark's own local loopback UI pages (/home, /audit, /agents, /insights, /copilot)
 *   so they always render natively inside the Electron shell instead of via an external mirror.
 * - Detect real legacy Electron browsing data in a profile directory without self-polluting from
 *   empty skeleton folders or uiSession() caches.
 * - Read and persist a one-shot engine decision (`engine-mode.json`) atomically.
 */
export const ENGINE_MODE_FILE = 'engine-mode.json';

export type EngineModeDecision = 'electron' | 'auto';
export type EngineModeReason = 'legacy-electron-data' | 'fresh-profile' | 'explicit-migration' | 'config-explicit';

export interface EngineModeRecord {
  version: 1;
  engine: EngineModeDecision;
  reason: EngineModeReason;
  decidedAt: string;
}

const WAYMARK_UI_PATH = /^\/(?:home|audit|agents|insights|copilot|dashboard|legacy\/audit)(?:\/|$)/i;
const WAYMARK_UI_PARAMS = ['agent-shell', 'waymark-window', 'waymark-input-shield', 'waymark-mirror'];
const ELECTRON_COOKIE_FILES = ['Network/Cookies', 'Cookies'];

function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/^\./, '');
  return clean === 'localhost' || clean.endsWith('.localhost') || clean === '::1' || /^127\./.test(clean);
}

/** Whether `address` is one of Waymark's own local loopback console / mirror / shell pages. */
export function isWaymarkLocalUiUrl(address?: string, server?: { host?: string; port?: number }): boolean {
  if (!address) return false;
  let url: URL;
  try { url = new URL(address); } catch { return false; }
  if (url.protocol === 'file:') {
    return WAYMARK_UI_PARAMS.some(param => url.searchParams.has(param));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (!isLoopbackHost(url.hostname)) return false;
  if (WAYMARK_UI_PARAMS.some(param => url.searchParams.has(param))) return true;
  if (server?.port !== undefined && url.port && Number(url.port) !== server.port) return false;
  return WAYMARK_UI_PATH.test(url.pathname);
}

function nonEmptyFile(path: string): boolean {
  try {
    const info = statSync(path);
    return info.isFile() && info.size > 0;
  } catch { return false; }
}

/** A sealed snapshot is only written when it holds a cookie, so it counts without being opened. */
export function hasSessionCookieSnapshot(profileDir: string): boolean {
  if (nonEmptyFile(join(profileDir, SESSION_COOKIES))) return true;
  const file = join(profileDir, PLAIN_SESSION_COOKIES);
  if (!nonEmptyFile(file)) return false;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { cookies?: Array<{ name?: unknown; domain?: unknown }> };
    if (!Array.isArray(parsed?.cookies) || parsed.cookies.length === 0) return false;
    return parsed.cookies.some(cookie => {
      if (!cookie || typeof cookie.name !== 'string' || !cookie.name) return false;
      const domain = typeof cookie.domain === 'string' ? cookie.domain : '';
      return !domain || !isLoopbackHost(domain);
    });
  } catch {
    return false;
  }
}

function hasCompactedLevelDb(profileDir: string): boolean {
  const leveldbDir = join(profileDir, 'Local Storage', 'leveldb');
  try {
    return readdirSync(leveldbDir).some(name => name.endsWith('.ldb') && nonEmptyFile(join(leveldbDir, name)));
  } catch {
    return false;
  }
}

/**
 * Whether `profileDir` holds genuine legacy Electron user browsing data (cookies or compacted
 * Local Storage). Empty skeleton folders, `Partitions/waymark-ui` caches, HTTP cache files,
 * and empty `waymark-session-cookies.json` snapshots never count as legacy Electron data.
 */
export function hasLegacyElectronBrowsingData(profileDir: string): boolean {
  if (!profileDir || !existsSync(profileDir)) return false;
  if (ELECTRON_COOKIE_FILES.some(rel => nonEmptyFile(join(profileDir, rel)))) return true;
  if (hasCompactedLevelDb(profileDir)) return true;
  if (hasSessionCookieSnapshot(profileDir)) return true;
  return false;
}

/** Read a persisted one-shot engine decision (`engine-mode.json`), if valid. */
export function readEngineMode(profileDir: string): EngineModeRecord | undefined {
  if (!profileDir) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(profileDir, ENGINE_MODE_FILE), 'utf8')) as Partial<EngineModeRecord>;
    if (
      parsed?.version === 1 &&
      (parsed.engine === 'electron' || parsed.engine === 'auto') &&
      typeof parsed.reason === 'string' &&
      typeof parsed.decidedAt === 'string'
    ) {
      return parsed as EngineModeRecord;
    }
  } catch { /* undecided */ }
  return undefined;
}

/** Atomically write `engine-mode.json` in `profileDir`. */
export function writeEngineMode(
  profileDir: string,
  engine: EngineModeDecision,
  reason: EngineModeReason,
  now = new Date()
): EngineModeRecord {
  const record: EngineModeRecord = { version: 1, engine, reason, decidedAt: now.toISOString() };
  mkdirSync(profileDir, { recursive: true });
  atomicWriteFileSync(join(profileDir, ENGINE_MODE_FILE), JSON.stringify(record, null, 2));
  return record;
}

/**
 * Resolve the one-shot desktop default engine mode for a profile directory.
 * - Existing valid `engine-mode.json` wins immediately (prevents second-launch flip-flop).
 * - Otherwise legacy Electron browsing data pins `'electron'`, while a fresh folder locks `'auto'`.
 * - `persist: false` peeks without creating directories or writing files.
 */
export function decideEngineMode(
  profileDir: string,
  options: { persist?: boolean; now?: Date } = {}
): EngineModeRecord {
  const existing = readEngineMode(profileDir);
  if (existing) return existing;
  const legacy = hasLegacyElectronBrowsingData(profileDir);
  const engine: EngineModeDecision = legacy ? 'electron' : 'auto';
  const reason: EngineModeReason = legacy ? 'legacy-electron-data' : 'fresh-profile';
  const now = options.now ?? new Date();
  if (options.persist) return writeEngineMode(profileDir, engine, reason, now);
  return { version: 1, engine, reason, decidedAt: now.toISOString() };
}

let autoInWindow = false;
/**
 * For a process of the desktop layout whose window cannot mirror a page of another browser (start.ts and the shell it
 * drives): from now on `auto` means Electron there, whatever is installed (#167). Returns how to take it back.
 */
export function keepAutoEngineInWindow(): () => void {
  autoInWindow = true;
  return () => { autoInWindow = false; };
}
export function autoEngineStaysInWindow(): boolean { return autoInWindow; }
