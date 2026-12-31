import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { atomicRename, atomicRenameSync, atomicWriteFileSync } from '../core/atomicWrite.js';
import { eachInTurn } from '../core/files.js';
import { chmod, copyFile, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { currentActor } from '../audit/Actor.js';
import { redactUrl } from '../audit/AuditLog.js';
import type { DownloadOptions } from '../core/options.js';
import { policyReferrer } from './network/referrer.js';
export type { DownloadOptions };

/**
 * Downloads (docs/downloads.md): Waymark fetches one explicit http(s) address with the tab's cookies, into its own
 * downloads folder, with a size and a time limit, and never opens or runs what it saved. A scanner the owner
 * configures (downloads.scanCommand) checks every file; a file it flags, or one it could not check, is quarantined and
 * never handed out. Without a scanner a file is reported as "not scanned": Waymark makes no claim that it is safe.
 */
export type ScanResult = 'not-scanned' | 'clean' | 'flagged' | 'scan-failed';

export interface DownloadRecord {
  id: string;
  name: string;
  /** Where the file is on the app's machine; absent when it was quarantined. */
  path?: string;
  bytes: number;
  sha256: string;
  contentType?: string;
  /** Address it came from, with credential-like query parameters masked; `waymark:...` for a file Waymark made. */
  url: string;
  pageId?: number;
  /** Profile of the tab the file came from. */
  profile?: string;
  /** The task it came for: the one that asked for it, or that had worked in the tab. */
  taskId?: string;
  createdAt: string;
  scan: ScanResult;
  scanner?: string;
  /** A type that runs when opened (programs, scripts, installers, shortcuts). Waymark never opens files. */
  executable: boolean;
  /** `running`: the browser is still receiving it. `not_saved`: a page began it and it did not arrive; `note` says why. */
  status: 'saved' | 'quarantined' | 'running' | 'not_saved';
  note?: string;
}

export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 60000;
const MAX_REDIRECTS = 5;
const CHUNK_LIMIT = 4 * 1024 * 1024;

const EXECUTABLE = /\.(exe|msi|msix|msp|com|scr|pif|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|cpl|dll|sys|jar|lnk|url|reg|inf|scf|appx|appxbundle|application|gadget|sh|bash|zsh|command|run|bin|app|dmg|pkg|deb|rpm|apk|iso|img|vhd|vhdx|docm|xlsm|pptm)$/i;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** A file name that is safe to create on Windows, macOS and Linux: no folders, no reserved names, bounded length. */
export function sanitizeFileName(raw: string | undefined): string {
  let name = (raw ?? '').normalize('NFC').split(/[\\/]/).pop() ?? '';
  // Control characters, characters Windows refuses, and bidi overrides that disguise extensions (evil‮fdp.exe).
  name = name.replace(/[\u0000-\u001f\u007f<>:"|?*‎‏‪-‮⁦-⁩]/g, '_').replace(/[. ]+$/, '').replace(/^[. ]+/, '').trim();
  if (!name || /^_+$/.test(name)) name = 'download';
  if (RESERVED.test(name)) name = `_${name}`;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
  const stem = ext ? name.slice(0, dot) : name;
  // 150 bytes leaves room for the folder on Windows' 260-character paths.
  let shortStem = stem;
  while (Buffer.byteLength(shortStem + ext) > 150) shortStem = [...shortStem].slice(0, -1).join('');
  return (shortStem || 'download') + ext;
}

/** What a server that does not write UTF-8 writes in, by the language of the computer, as browsers guess it. */
const LEGACY: Record<string, string> = { zh: 'gb18030', 'zh-TW': 'big5', 'zh-HK': 'big5', ja: 'shift_jis', ko: 'euc-kr', ru: 'windows-1251', uk: 'windows-1251' };
function textOf(bytes: Buffer, locale: string, charset = 'utf-8'): string {
  for (const label of [charset, 'utf-8', LEGACY[locale] ?? LEGACY[locale.split('-')[0]] ?? 'windows-1252']) { try { return new TextDecoder(label, { fatal: true }).decode(bytes); } catch { /* the next */ } }
  return bytes.toString('latin1');
}
/** Text in which `%E6` or, in a mail header's words, `=E6` stands for a byte. A sign that stands for itself stays. */
const unescaped = (text: string, sign: '%' | '=', locale: string, charset?: string) => !new RegExp(`${sign}[0-9a-f]{2}`, 'i').test(text) ? text
  : textOf(Buffer.concat(text.split(new RegExp(`(${sign}[0-9a-f]{2})`, 'i')).map((part, at) => at % 2 ? Buffer.from(part.slice(1), 'hex') : Buffer.from(part))), locale, charset);

/** The file name a server gave (Content-Disposition, RFC 6266/5987, and what browsers read besides), or the last part of the address. */
export function fileNameFor(contentDisposition: string | null, url: string, locale = Intl.DateTimeFormat().resolvedOptions().locale): string {
  if (contentDisposition) {
    const extended = /filename\*\s*=\s*"?([^'";]*)'[^']*'([^;"]+)/i.exec(contentDisposition);
    if (extended) return unescaped(extended[2].trim(), '%', locale, extended[1].trim() || undefined);
    // A header arrives as one character for each byte, whatever the server wrote it in.
    const header = /^[\u0000-\u00ff]*$/.test(contentDisposition) ? textOf(Buffer.from(contentDisposition, 'latin1'), locale) : contentDisposition;
    const plain = /filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]+)/i.exec(header);
    if (plain) {
      const given = plain[2]?.replace(/\\(["\\])/g, '$1') ?? plain[1];
      const words = given.replace(/=\?([\w-]+)\?([bq])\?([^?]*)\?=(?:\s+(?==\?))?/gi, (_word, charset: string, way: string, text: string) => way.toLowerCase() === 'b' ? textOf(Buffer.from(text, 'base64'), locale, charset) : unescaped(text.replace(/_/g, ' '), '=', locale, charset));
      return unescaped(words, '%', locale).trim();
    }
  }
  try { return unescaped(new URL(url).pathname.split('/').filter(Boolean).pop() ?? '', '%', locale); } catch { return ''; }
}

export function isExecutableName(name: string): boolean { return EXECUTABLE.test(name); }

/** What the ledger keeps of a download. */
export function downloadDetail(record: DownloadRecord): Record<string, unknown> {
  const { id, name, bytes, sha256, contentType, scan, executable, status } = record;
  return { id, name, bytes, sha256, contentType, scan, executable, status };
}

const newId = () => `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}-${randomUUID().slice(0, 8)}`;

/** A file that a page has begun to save. */
export function newDownload({ name: given, url, contentType, pageId, profile, taskId }: { name: string; url: string; contentType?: string; pageId?: number; profile?: string; taskId?: string }): DownloadRecord {
  const name = sanitizeFileName(given);
  return {
    id: newId(), name, bytes: 0, sha256: '', ...(contentType ? { contentType } : {}), url: addressOf(url), ...(pageId === undefined ? {} : { pageId }), ...(profile ? { profile } : {}), ...(taskId ? { taskId } : {}),
    createdAt: new Date().toISOString(), scan: 'not-scanned', executable: isExecutableName(name), status: 'running'
  };
}

/** A file that a call asked for belongs to the caller's task. */
const forTask = () => { const taskId = currentActor()?.taskId; return taskId ? { taskId } : {}; };

/** A `data:` address is the file itself, so of that only the type is kept. */
const addressOf = (url: string) => /^data:/i.test(url) ? url.slice(0, 200).split(',')[0] : redactUrl(url);

export class DownloadStore {
  readonly directory: string;
  /** Hears that something in the list is new, gone or in another state, but not what: whoever listens may not be allowed to know. */
  onChange?: () => void;
  constructor(private options: DownloadOptions, directory: string) { this.directory = directory; }

  limits(): { maxBytes: number; timeoutMs: number } {
    return { maxBytes: this.options.maxBytes ?? DEFAULT_MAX_BYTES, timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS };
  }

  /**
   * Fetch one address into its own folder. `cookies` gives the Cookie header for each address on the way (redirects
   * included), so a cookie only goes to the site it belongs to. `fetch` is the way of the profile (ownRequests), and there
   * is no other: a request without one would show the site this computer's own address (#510). The file is written as it arrives and removed again if
   * it grows past maxBytes, the time runs out, or the server answers with an error.
   */
  async fetch(input: { url: string; cookies: (url: string) => Promise<string>; userAgent?: string; referer?: string; pageId?: number; profile?: string; maxBytes?: number; timeoutMs?: number; refuseOrigins?: string[]; fetch: typeof fetch }): Promise<DownloadRecord> {
    const limits = this.limits();
    const maxBytes = Math.min(input.maxBytes ?? limits.maxBytes, limits.maxBytes);
    // A caller may ask for less than the owner's limits, never for more, and is told where they are set.
    const timeoutMs = Math.min(input.timeoutMs ?? limits.timeoutMs, limits.timeoutMs);
    const owners = (input.maxBytes ?? limits.maxBytes) < limits.maxBytes ? '' : ' (downloads.maxBytes in the settings)';
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`The download did not finish within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}${(input.timeoutMs ?? limits.timeoutMs) < limits.timeoutMs ? '' : ' (downloads.timeoutMs in the settings)'}`)), timeoutMs);
    timer.unref?.();
    const id = newId();
    const folder = join(this.directory, id);
    let target = '';
    try {
      let url = checkAddress(input.url, input.refuseOrigins);
      let response: Response | undefined;
      for (let hop = 0; ; hop++) {
        const cookie = await input.cookies(url);
        // Per hop, the Referer the tab itself would send there (network/referrer.ts); a full cross-origin page address
        // is refused by Chromium's network stack with ERR_BLOCKED_BY_CLIENT (issue #64).
        const referer = policyReferrer(input.referer, url);
        response = await input.fetch(url, {
          redirect: 'manual', signal: abort.signal,
          headers: { accept: '*/*', ...(input.userAgent ? { 'user-agent': input.userAgent } : {}), ...(referer ? { referer } : {}), ...(cookie ? { cookie } : {}) }
        });
        if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
          await response.body?.cancel().catch(() => undefined);
          if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
          url = checkAddress(new URL(response.headers.get('location')!, url).href, input.refuseOrigins);
          continue;
        }
        break;
      }
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`The server answered ${response.status} ${response.statusText}`.trim()); }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel().catch(() => undefined); throw new Error(`The file is ${declared} bytes, more than the ${maxBytes}-byte limit${owners}`); }
      const name = sanitizeFileName(fileNameFor(response.headers.get('content-disposition'), url));
      // The file lives in its own subfolder, apart from download.json and quarantine/, so no server-chosen name
      // (download.json, quarantine) can overwrite Waymark's record of it.
      mkdirSync(join(folder, 'file'), { recursive: true });
      target = join(folder, 'file', name);
      const hash = createHash('sha256');
      let bytes = 0;
      // Owner read/write only: no execute bit, and not readable by other accounts on the machine.
      const handle = await open(target, 'wx', 0o600);
      try {
        const reader = response.body?.getReader();
        while (reader) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error(`The file is larger than the ${maxBytes}-byte limit; the part already received was deleted${owners}`); }
          hash.update(value);
          await handle.write(value);
        }
      } finally { await handle.close(); }
      markFromInternet(target, url, input.referer);
      const record: DownloadRecord = {
        id, name, path: target, bytes, sha256: hash.digest('hex'), contentType: response.headers.get('content-type') ?? undefined,
        url: redactUrl(url), pageId: input.pageId, profile: input.profile, ...forTask(), createdAt: new Date().toISOString(), scan: 'not-scanned', executable: isExecutableName(name), status: 'saved'
      };
      await this.scan(record, folder);
      this.note(folder, record);
      return record;
    } catch (error) {
      if (target || existsSync(folder)) rmSync(folder, { recursive: true, force: true });
      const reason = abort.signal.aborted && abort.signal.reason instanceof Error ? abort.signal.reason : error;
      throw reason instanceof Error ? reason : new Error(String(reason));
    } finally { clearTimeout(timer); }
  }

  /**
   * Keep a file that Waymark made itself, such as an exported table (#121) or a long result (#220): in a folder of its
   * own, under a cleaned name. `bytes` may come in parts, so that the whole need not be in memory.
   */
  async save(input: { name: string; bytes: Buffer | AsyncIterable<Buffer>; contentType: string; source: string; profile?: string }): Promise<DownloadRecord> {
    const id = newId(), folder = join(this.directory, id), name = sanitizeFileName(input.name), path = join(folder, 'file', name);
    try {
      mkdirSync(join(folder, 'file'), { recursive: true });
      const hash = createHash('sha256'), handle = await open(path, 'wx', 0o600);
      let bytes = 0;
      try {
        for await (const part of Buffer.isBuffer(input.bytes) ? [input.bytes] : input.bytes) { hash.update(part); bytes += part.length; await handle.writeFile(part); }
      } finally { await handle.close(); }
      const record: DownloadRecord = {
        id, name, path, bytes, sha256: hash.digest('hex'), contentType: input.contentType,
        url: `waymark:${input.source}`, ...(input.profile ? { profile: input.profile } : {}), ...forTask(), createdAt: new Date().toISOString(), scan: 'not-scanned', executable: false, status: 'saved'
      };
      await this.scan(record, folder);
      this.note(folder, record);
      return record;
    } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error; }
  }

  /**
   * Take over a file the browser has written for a page. The size limit for fetching does not hold here: it is there
   * for what a call may ask Waymark to load, and this is on the disk already. One the owner has set does.
   */
  async adopt(started: DownloadRecord, file: string, referer?: string): Promise<DownloadRecord> {
    const folder = join(this.directory, started.id), path = join(folder, 'file', started.name), { maxBytes } = this.options;
    try {
      const { size } = await stat(file);
      if (maxBytes !== undefined && size > maxBytes) throw new Error(`The file is ${size} bytes, more than the ${maxBytes}-byte limit (downloads.maxBytes in the settings)`);
      mkdirSync(join(folder, 'file'), { recursive: true });
      await atomicRename(file, path).catch(() => copyFile(file, path));
      await chmod(path, 0o600);
      markFromInternet(path, started.url, referer);
      const hash = createHash('sha256');
      for await (const part of createReadStream(path)) hash.update(part as Buffer);
      const record: DownloadRecord = { ...started, path, bytes: size, sha256: hash.digest('hex'), status: 'saved' };
      await this.scan(record, folder);
      this.note(folder, record);
      return record;
    } catch (error) { await rm(folder, { recursive: true, force: true }); throw error; }
  }

  changed(): void { try { this.onChange?.(); } catch { /* a listener's trouble is not the file's */ } }

  private note(folder: string, record: DownloadRecord): void {
    atomicWriteFileSync(join(folder, 'download.json'), JSON.stringify(record, null, 2));
    this.changed();
  }

  /** Leaves a trace of a file that did not arrive, for whoever looks for it in the list. */
  missed(started: DownloadRecord, note: string): DownloadRecord {
    const record: DownloadRecord = { ...started, status: 'not_saved', note };
    mkdirSync(join(this.directory, started.id), { recursive: true });
    this.note(join(this.directory, started.id), record);
    return record;
  }

  /** Run the owner's scanner. A file it flags, or that it could not check, goes to quarantine and is not handed out. */
  private async scan(record: DownloadRecord, folder: string): Promise<void> {
    const command = this.options.scanCommand;
    if (!command?.length) return;
    record.scanner = basename(command[0]);
    const outcome = await runScanner(command, record.path!, this.options.scanTimeoutMs ?? 120000);
    record.scan = outcome.code === 0 ? 'clean' : outcome.code === undefined ? 'scan-failed' : 'flagged';
    if (record.scan === 'clean') return;
    const quarantine = join(folder, 'quarantine');
    mkdirSync(quarantine, { recursive: true });
    atomicRenameSync(record.path!, join(quarantine, `${record.name}.quarantined`));
    record.path = undefined;
    record.status = 'quarantined';
    record.note = record.scan === 'flagged' ? `The scanner reported a problem (exit ${outcome.code}); the file is quarantined and not handed out.` : `The scanner could not check the file (${outcome.error}); the file is quarantined and not handed out.`;
  }

  async list(): Promise<DownloadRecord[]> {
    const found: DownloadRecord[] = [];
    await eachInTurn(await readdir(this.directory).catch(() => []), async id => {
      const text = await readFile(join(this.directory, id, 'download.json'), 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; });
      if (text !== undefined) found.push(JSON.parse(text) as DownloadRecord);
    });
    return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): DownloadRecord {
    if (!/^[0-9TZ]+-[0-9a-f]{8}$/.test(id)) throw new Error(`Unknown download ${id}`);
    const file = join(this.directory, id, 'download.json');
    if (!existsSync(file)) throw new Error(`Unknown download ${id}`);
    return JSON.parse(readFileSync(file, 'utf8')) as DownloadRecord;
  }

  /** Part of a saved file, for callers on another machine; quarantined files are never read out. */
  async read(id: string, offset = 0, length = CHUNK_LIMIT): Promise<{ id: string; offset: number; bytes: number; total: number; done: boolean; base64: string; sha256: string }> {
    const record = this.get(id);
    if (record.status !== 'saved' || !record.path) throw new Error(`Download ${id} ${record.status === 'not_saved' ? 'was not saved' : 'is quarantined'}: ${record.note ?? 'not handed out'}`);
    const size = Math.min(Math.max(1, length), CHUNK_LIMIT);
    const start = Math.max(0, Math.floor(offset));
    const handle = await open(record.path, 'r');
    try {
      const buffer = Buffer.alloc(Math.max(0, Math.min(size, record.bytes - start)));
      const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, start) : { bytesRead: 0 };
      return { id, offset: start, bytes: bytesRead, total: record.bytes, done: start + bytesRead >= record.bytes, base64: buffer.subarray(0, bytesRead).toString('base64'), sha256: record.sha256 };
    } finally { await handle.close(); }
  }

  async remove(id: string): Promise<{ deleted: string }> {
    this.get(id);
    await rm(join(this.directory, id), { recursive: true, force: true });
    this.changed();
    return { deleted: id };
  }
}

/** Only plain http(s) addresses, without user:password, and not Waymark's own server. */
function checkAddress(raw: string, refuseOrigins: string[] = []): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`Not a valid address: ${raw.slice(0, 200)}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Only http and https addresses can be downloaded, not ${url.protocol} (a blob: or data: link exists only inside the page: click what makes the page save it, and the file is in the list of downloads)`);
  if (url.username || url.password) throw new Error('Addresses with a user name or password in them are not downloaded');
  if (refuseOrigins.includes(url.origin)) throw new Error('Waymark does not download from its own server');
  return url.href;
}

/** Windows: mark the file as coming from the internet (Zone 3), like browsers do, so SmartScreen and Office apply. */
function markFromInternet(file: string, url: string, referer?: string): void {
  if (process.platform !== 'win32') return;
  try { writeFileSync(`${file}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\n${referer && /^https?:/.test(referer) ? `ReferrerUrl=${redactUrl(referer)}\r\n` : ''}HostUrl=${redactUrl(url)}\r\n`); }
  catch { /* not NTFS */ }
}

function runScanner(command: string[], file: string, timeoutMs: number): Promise<{ code?: number; error?: string }> {
  return new Promise(resolve => {
    let settled = false;
    const done = (value: { code?: number; error?: string }) => { if (!settled) { settled = true; resolve(value); } };
    try {
      const args = command.slice(1).map(part => part.split('{file}').join(file));
      if (!command.slice(1).some(part => part.includes('{file}'))) args.push(file);
      const child = spawn(command[0], args, { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => { child.kill(); done({ error: `no answer within ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
      child.on('error', error => { clearTimeout(timer); done({ error: error.message }); });
      child.on('exit', (code, signal) => { clearTimeout(timer); done(code === null ? { error: `stopped by ${signal}` } : { code }); });
    } catch (error) { done({ error: error instanceof Error ? error.message : String(error) }); }
  });
}
