import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomicWrite.js';

/**
 * What one Waymark leaves for the next when it restarts for an update and its browsers stay open (#142). Each running
 * browser has a record in its own folder; what belongs to the instance (MCP sessions, tasks, help requests) lies in
 * browser.userDataDir. Both are written once, readable by the user only, and deleted by whoever reads them.
 *
 * A release reads every version up to its own and writes the last one its predecessor read, so going back works.
 */
export const FIRST_VERSION = 1;
/**
 * The tabs of a browser that a window of the desktop leaves (#496). Up to 0.43 a window would have taken such a browser over
 * without a place for its tabs. As the record of a later release it is closed cleanly there, and the tabs come back as before.
 */
export const WINDOW_VERSION = 2;
export const HANDOVER_VERSION = WINDOW_VERSION;
export const BROWSER_RECORD = 'waymark-browser-handover.json';
export const INSTANCE_RECORD = 'waymark-handover.json';
/** An instance record older than this describes work nobody waits for any more. */
export const INSTANCE_RECORD_TTL_MS = 10 * 60_000;

export interface HandoverPage {
  /** The DevTools target, by which the next process recognises the tab. */
  targetId: string;
  id: number;
  url: string;
  title: string;
  /** Actor that opened it, and what it belongs to. */
  opener?: unknown;
  ownership?: unknown;
  pinnedReason?: string;
}

/**
 * One tab of the desktop's window, in a list from left to right (#496): a tab of a site by its number, which it keeps, or a
 * page of Waymark itself by its path.
 */
export interface StripTab { page?: number; path?: string; profile?: string; front?: true }

export interface BrowserRecord {
  /** Chrome retains its proxy argument across an update. No upstream address or credential goes here. */
  listener?: { kind: 'bridge'; port: number } | { kind: 'pool'; port: number; node: string };
  version: number;
  app: string;
  createdAt: string;
  /** Until when somebody keeps the browser open for the next process. */
  deadline: string;
  profile: string;
  engine: 'chrome' | 'edge' | 'chromium';
  executablePath: string;
  /** The browser process: its number, and when it started, because numbers are given out again. */
  pid: number;
  started: string;
  /** Its DevTools port, and the port and one-time token of the keeper that holds it. */
  port: number;
  keeperPort: number;
  token: string;
  engineVersion: string;
  /** The network path the browser was started with, as a fingerprint without addresses. */
  route: string;
  /** The identity in effect (LaunchIdentity). Absent for `persona: "off"`. */
  identity?: unknown;
  /** Open tabs, and a blank page of Waymark's own that is not one. */
  pages: HandoverPage[];
  helper?: string;
}

/**
 * Undefined: no record, or one this release cannot read. Either way the file is gone afterwards. With `later` a record
 * of a later version comes back too: pid, started, port, keeperPort and token keep their meaning in every version, so
 * that any release can close a browser it cannot take over.
 */
export function takeRecord<T extends { version: number }>(folder: string, name: string, later = false): T | undefined {
  const file = join(folder, name);
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return undefined; }
  rmSync(file, { force: true });
  try {
    const record = JSON.parse(text) as T;
    return Number.isInteger(record?.version) && record.version >= 1 && (later || record.version <= HANDOVER_VERSION) ? record : undefined;
  } catch { return undefined; }
}

export function writeRecord(folder: string, name: string, record: { version: number }): string {
  const file = join(folder, name);
  atomicWriteFileSync(file, JSON.stringify(record), { mode: 0o600 });
  return file;
}

export const dropRecord = (folder: string, name: string): void => rmSync(join(folder, name), { force: true });

/** Whether a browser is being kept open on this profile folder or on an engine folder inside it. Its own files are then the browser's to write. */
export function keptOpen(profileFolder: string): boolean { return browserRecords(profileFolder).length > 0; }

/** The folders below a profile folder that hold a browser's record: the folder itself and `engine-*`. */
export function browserRecords(profileFolder: string): string[] {
  let names: string[] = [];
  try { names = readdirSync(profileFolder).filter(name => name.startsWith('engine-')); } catch { return []; }
  return [profileFolder, ...names.map(name => join(profileFolder, name))].filter(folder => existsSync(join(folder, BROWSER_RECORD)));
}
