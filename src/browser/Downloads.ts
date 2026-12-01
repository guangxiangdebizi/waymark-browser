import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { redactUrl } from '../audit/AuditLog.js';

/**
 * Downloads (docs/downloads.md): Waymark fetches one explicit http(s) address with the tab's cookies, into its own
 * downloads folder, with a size and a time limit, and never opens or runs what it saved. A scanner the owner
 * configures (downloads.scanCommand) checks every file; a file it flags, or one it could not check, is quarantined and
 * never handed out. Without a scanner a file is reported as "not scanned": Waymark makes no claim that it is safe.
 */
export interface DownloadOptions {
  /** Folder for downloads (default ./data/downloads): <id>/download.json, <id>/file/<name>, <id>/quarantine/. */
  directory?: string;
  /** Largest file accepted, bytes (default 50 MB). */
  maxBytes?: number;
  /** Longest a download may take, ms (default 60 s). */
  timeoutMs?: number;
  /** A malware scanner run on every file: argv with {file} for the path; exit 0 = no threat found. */
  scanCommand?: string[];
  /** Longest a scan may take, ms (default 120 s). */
  scanTimeoutMs?: number;
}

export type ScanResult = 'not-scanned' | 'clean' | 'flagged' | 'scan-failed';

export interface DownloadRecord {
  id: string;
  name: string;
  /** Where the file is on the app's machine; absent when it was quarantined. */
  path?: string;
  bytes: number;
  sha256: string;
  contentType?: string;
  /** Address it came from, with credential-like query parameters masked. */
  url: string;
  pageId?: number;
  createdAt: string;
  scan: ScanResult;
  scanner?: string;
  /** A type that runs when opened (programs, scripts, installers, shortcuts). Waymark never opens files. */
  executable: boolean;
  status: 'saved' | 'quarantined';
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

/** The file name a server gave (Content-Disposition, RFC 6266/5987), or the last part of the address. */
export function fileNameFor(contentDisposition: string | null, url: string): string {
  if (contentDisposition) {
    const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(contentDisposition);
    if (extended) { try { return decodeURIComponent(extended[2].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ } }
    const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(contentDisposition);
    if (plain) return (plain[2] ?? plain[1]).trim();
  }
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : '';
  } catch { return ''; }
}

export function isExecutableName(name: string): boolean { return EXECUTABLE.test(name); }

export class DownloadStore {
  readonly directory: string;
  constructor(private options: DownloadOptions, directory: string) { this.directory = directory; }

  limits(): { maxBytes: number; timeoutMs: number } {
    return { maxBytes: this.options.maxBytes ?? DEFAULT_MAX_BYTES, timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS };
  }

  /**
   * Fetch one address into its own folder. `cookies` gives the Cookie header for each address on the way (redirects
   * included), so a cookie only goes to the site it belongs to. The file is written as it arrives and removed again if
   * it grows past maxBytes, the time runs out, or the server answers with an error.
   */
  async fetch(input: { url: string; cookies: (url: string) => Promise<string>; userAgent?: string; referer?: string; pageId?: number; maxBytes?: number; timeoutMs?: number; refuseOrigins?: string[]; fetch?: typeof fetch }): Promise<DownloadRecord> {
    const limits = this.limits();
    const maxBytes = Math.min(input.maxBytes ?? limits.maxBytes, limits.maxBytes);
    // A caller may ask for less than the owner's limits, never for more.
    const timeoutMs = Math.min(input.timeoutMs ?? limits.timeoutMs, limits.timeoutMs);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`The download did not finish within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}`)), timeoutMs);
    timer.unref?.();
    const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}-${randomUUID().slice(0, 8)}`;
    const folder = join(this.directory, id);
    let target = '';
    try {
      let url = checkAddress(input.url, input.refuseOrigins);
      let response: Response | undefined;
      for (let hop = 0; ; hop++) {
        const cookie = await input.cookies(url);
        response = await (input.fetch ?? fetch)(url, {
          redirect: 'manual', signal: abort.signal,
          headers: { accept: '*/*', ...(input.userAgent ? { 'user-agent': input.userAgent } : {}), ...(input.referer && /^https?:/.test(input.referer) ? { referer: input.referer } : {}), ...(cookie ? { cookie } : {}) }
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
      if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel().catch(() => undefined); throw new Error(`The file is ${declared} bytes, more than the ${maxBytes}-byte limit`); }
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
          if (bytes > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error(`The file is larger than the ${maxBytes}-byte limit; the part already received was deleted`); }
          hash.update(value);
          await handle.write(value);
        }
      } finally { await handle.close(); }
      markFromInternet(target, url, input.referer);
      const record: DownloadRecord = {
        id, name, path: target, bytes, sha256: hash.digest('hex'), contentType: response.headers.get('content-type') ?? undefined,
        url: redactUrl(url), pageId: input.pageId, createdAt: new Date().toISOString(), scan: 'not-scanned', executable: isExecutableName(name), status: 'saved'
      };
      await this.scan(record, folder);
      writeFileSync(join(folder, 'download.json'), JSON.stringify(record, null, 2));
      return record;
    } catch (error) {
      if (target || existsSync(folder)) rmSync(folder, { recursive: true, force: true });
      const reason = abort.signal.aborted && abort.signal.reason instanceof Error ? abort.signal.reason : error;
      throw reason instanceof Error ? reason : new Error(String(reason));
    } finally { clearTimeout(timer); }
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
    renameSync(record.path!, join(quarantine, `${record.name}.quarantined`));
    record.path = undefined;
    record.status = 'quarantined';
    record.note = record.scan === 'flagged' ? `The scanner reported a problem (exit ${outcome.code}); the file is quarantined and not handed out.` : `The scanner could not check the file (${outcome.error}); the file is quarantined and not handed out.`;
  }

  list(): DownloadRecord[] {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory).filter(id => existsSync(join(this.directory, id, 'download.json')))
      .map(id => JSON.parse(readFileSync(join(this.directory, id, 'download.json'), 'utf8')) as DownloadRecord)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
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
    if (record.status !== 'saved' || !record.path) throw new Error(`Download ${id} is quarantined: ${record.note ?? 'not handed out'}`);
    const size = Math.min(Math.max(1, length), CHUNK_LIMIT);
    const start = Math.max(0, Math.floor(offset));
    const handle = await open(record.path, 'r');
    try {
      const buffer = Buffer.alloc(Math.max(0, Math.min(size, record.bytes - start)));
      const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, start) : { bytesRead: 0 };
      return { id, offset: start, bytes: bytesRead, total: record.bytes, done: start + bytesRead >= record.bytes, base64: buffer.subarray(0, bytesRead).toString('base64'), sha256: record.sha256 };
    } finally { await handle.close(); }
  }

  remove(id: string): { deleted: string } {
    this.get(id);
    rmSync(join(this.directory, id), { recursive: true, force: true });
    return { deleted: id };
  }
}

/** Only plain http(s) addresses, without user:password, and not Waymark's own server. */
function checkAddress(raw: string, refuseOrigins: string[] = []): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`Not a valid address: ${raw.slice(0, 200)}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Only http and https addresses can be downloaded, not ${url.protocol} (a blob: or data: link exists only inside the page)`);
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
