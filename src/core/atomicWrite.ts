import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * One way to replace a state file (issue #12). Every write goes to a unique temporary file beside the target, is
 * flushed to disk, and is then renamed over the target. On Windows that rename (MoveFileEx) fails with EPERM, EACCES
 * or EBUSY while another process holds the target or the temporary file open without FILE_SHARE_DELETE: Defender,
 * the search indexer, a reader of the same file. Those codes are transient by nature, so the rename is retried with
 * bounded exponential backoff and jitter; on Windows a target held open by a FILE_SHARE_DELETE reader is first moved
 * aside so the new file can take its name (replaceDisplacing). Two saves of one path never race on a shared ".tmp"
 * name, and concurrent asynchronous writes of one path coalesce: one write is in flight, and the latest content queued
 * behind it wins.
 *
 * This is the only module under src/ that may import fs rename/renameSync (scripts/check-arch-gates.mjs).
 */

export const RETRYABLE_FS_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_RETRIES = 8;
const DEFAULT_BASE_DELAY_MS = 8;
const MAX_DELAY_MS = 250;

/** Whether a failed rename is the transient kind a Windows file lock produces. */
export function isRetryableRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code);
}

/** The asynchronous file operations atomicWriteFile uses; tests inject them to simulate transient Windows locks. */
export interface AtomicFsOps {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  open(path: string, flags: string, mode?: number): Promise<Pick<FileHandle, 'writeFile' | 'sync' | 'close'>>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

/** The synchronous counterparts, injectable for the same reason. */
export interface AtomicFsSyncOps {
  mkdirSync(path: string, options: { recursive: true }): unknown;
  openSync(path: string, flags: string, mode?: number): number;
  writeFileSync(fd: number, data: string | Buffer): void;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync(from: string, to: string): void;
  unlinkSync(path: string): void;
}

export interface RetryOptions { maxRetries?: number; baseDelayMs?: number }
export interface AtomicWriteOptions extends RetryOptions { mode?: number; fsOps?: AtomicFsOps }
export interface AtomicWriteSyncOptions extends RetryOptions { mode?: number; fsOps?: AtomicFsSyncOps }
export interface AtomicRenameOptions extends RetryOptions { fsOps?: Pick<AtomicFsOps, 'rename'> }
export interface AtomicRenameSyncOptions extends RetryOptions { fsOps?: Pick<AtomicFsSyncOps, 'renameSync'> }

/** Process-wide counters: write cycles run, writes coalesced into a later cycle, renames retried after a lock. */
export const atomicWriteMetrics = { cycles: 0, coalesced: 0, retries: 0 };

const nodeOps: AtomicFsOps = { mkdir, open, rename, unlink };
const nodeSyncOps: AtomicFsSyncOps = { mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync };

/** Backoff before retry `attempt` (0-based): base * 2^attempt, capped, with jitter in [50%, 100%]. */
export function retryDelayMs(attempt: number, baseDelayMs = DEFAULT_BASE_DELAY_MS): number {
  const ceiling = Math.min(MAX_DELAY_MS, Math.max(0, baseDelayMs) * 2 ** attempt);
  return Math.round(ceiling * (0.5 + Math.random() * 0.5));
}

/** A blocking pause that does not spin the CPU (Atomics.wait is allowed on Node's main thread). */
function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function temporaryFor(resolved: string): string {
  return join(dirname(resolved), `.${basename(resolved)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
}

const LEFTOVER = /^\.(.+)\.(\d+)\.[0-9a-f]{12}\.tmp$/;
const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return codeOf(error) === 'EPERM'; } };

/**
 * For a start: what processes that ended in the middle of a write have left in a folder. Between the two renames of
 * replaceDisplacing there is no target, and the old content and the new lie beside its place. The new one was whole on
 * the disk before anything moved, so it takes the name; every other leftover goes. A process that runs settles its own.
 */
export function settleWrites(folder: string): void {
  const left = new Map<string, Array<{ path: string; at: number }>>();
  try {
    for (const name of readdirSync(folder)) {
      const [, target, pid] = LEFTOVER.exec(name) ?? [], path = join(folder, name);
      if (target && !running(Number(pid))) left.set(target, [...left.get(target) ?? [], { path, at: statSync(path).mtimeMs }]);
    }
    for (const [target, files] of left) {
      const [latest] = files.sort((a, b) => b.at - a.at);
      if (files.length > 1 && !existsSync(join(folder, target))) atomicRenameSync(latest.path, join(folder, target));
      for (const { path } of files) if (existsSync(path)) unlinkSync(path);
    }
  } catch { /* No such folder, or one that cannot be changed: whoever reads the file says so. */ }
}

async function withRetry<T>(work: () => Promise<T>, options: RetryOptions): Promise<T> {
  const retries = options.maxRetries ?? DEFAULT_RETRIES;
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (error) {
      if (attempt >= retries || !isRetryableRenameError(error)) throw error;
      atomicWriteMetrics.retries++;
      await new Promise(done => setTimeout(done, retryDelayMs(attempt, options.baseDelayMs)));
    }
  }
}

function withRetrySync<T>(work: () => T, options: RetryOptions): T {
  const retries = options.maxRetries ?? DEFAULT_RETRIES;
  for (let attempt = 0; ; attempt++) {
    try { return work(); }
    catch (error) {
      if (attempt >= retries || !isRetryableRenameError(error)) throw error;
      atomicWriteMetrics.retries++;
      sleepSync(retryDelayMs(attempt, options.baseDelayMs));
    }
  }
}

/** Whether to use the displacement replace below: only on Windows, and only with the real fs (injected ops keep their exact call counts). */
function displacesOnWindows(options: { fsOps?: unknown }): boolean {
  return process.platform === 'win32' && !options.fsOps;
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/**
 * Replace `resolved` with `temporary` while a reader may hold `resolved` open (Windows NTFS). libuv opens every file
 * with FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, but uv_fs_rename is MoveFileExW(MOVEFILE_REPLACE_EXISTING)
 * without POSIX semantics, which NTFS refuses (EPERM) while any handle is open on the target. The open file itself may
 * be renamed, though, because the reader granted FILE_SHARE_DELETE: move it aside to a unique sibling, put the new
 * file in its place, then unlink the displaced file (uv_fs_unlink uses POSIX delete semantics on Windows 10 1903+, so
 * its name goes at once while the reader keeps the old bytes until it closes). A lock without FILE_SHARE_DELETE
 * (Defender, the indexer) refuses the move aside too; that error goes back to the caller's bounded retry loop.
 * If the new file cannot be put in place after the old one moved aside, the old one is moved back before rethrowing.
 */
export async function replaceDisplacing(temporary: string, resolved: string, ops: Pick<AtomicFsOps, 'rename' | 'unlink'> = nodeOps): Promise<void> {
  try { await ops.rename(temporary, resolved); return; }
  catch (error) { if (!isRetryableRenameError(error)) throw error; }
  const displaced = temporaryFor(resolved);
  try { await ops.rename(resolved, displaced); }
  catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    await ops.rename(temporary, resolved); // the target went away meanwhile: nothing left to replace
    return;
  }
  try { await ops.rename(temporary, resolved); }
  catch (error) { await ops.rename(displaced, resolved).catch(() => undefined); throw error; }
  await ops.unlink(displaced).catch(() => undefined);
}

/** The synchronous counterpart of replaceDisplacing. */
export function replaceDisplacingSync(temporary: string, resolved: string, ops: Pick<AtomicFsSyncOps, 'renameSync' | 'unlinkSync'> = nodeSyncOps): void {
  try { ops.renameSync(temporary, resolved); return; }
  catch (error) { if (!isRetryableRenameError(error)) throw error; }
  const displaced = temporaryFor(resolved);
  try { ops.renameSync(resolved, displaced); }
  catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    ops.renameSync(temporary, resolved);
    return;
  }
  try { ops.renameSync(temporary, resolved); }
  catch (error) { try { ops.renameSync(displaced, resolved); } catch { /* best effort: keep the original error */ } throw error; }
  try { ops.unlinkSync(displaced); } catch { /* best effort */ }
}

/** Rename with bounded retry on transient Windows lock codes (staged directories, quarantined files). */
export function atomicRename(from: string, to: string, options: AtomicRenameOptions = {}): Promise<void> {
  const ops = options.fsOps ?? nodeOps;
  return withRetry(() => ops.rename(from, to), options);
}

export function atomicRenameSync(from: string, to: string, options: AtomicRenameSyncOptions = {}): void {
  const ops = options.fsOps ?? nodeSyncOps;
  withRetrySync(() => ops.renameSync(from, to), options);
}

async function writeOnce(resolved: string, data: Content, options: AtomicWriteOptions, slot: Slot): Promise<void> {
  const ops = options.fsOps ?? nodeOps;
  await ops.mkdir(dirname(resolved), { recursive: true });
  const temporary = temporaryFor(resolved);
  let renamed = false;
  try {
    const handle = await ops.open(temporary, 'wx', options.mode);
    try {
      for (const piece of typeof data === 'string' || Buffer.isBuffer(data) ? [data] : data) await handle.writeFile(piece);
      await handle.sync();
    } finally { await handle.close(); }
    const replace = displacesOnWindows(options) ? () => replaceDisplacing(temporary, resolved) : () => ops.rename(temporary, resolved);
    await withRetry(async () => { if (!slot.outdated) { await replace(); renamed = true; } }, options);
  } finally {
    if (!renamed) await ops.unlink(temporary).catch(() => undefined);
  }
}

interface Waiter { resolve(): void; reject(error: unknown): void }
/** Pieces are written one after the other: a text of megabytes would hold this thread while it is made into bytes. */
type Content = string | Buffer | readonly string[];
interface Queued { data: Content; options: AtomicWriteOptions; waiters: Waiter[] }
/** `outdated`: a synchronous write has put newer content there since, which this one must not replace. */
interface Slot { next?: Queued; outdated?: boolean }
/** Per resolved path: whether a write is in flight, and the latest content queued behind it. */
const inFlight = new Map<string, Slot>();

function startCycle(key: string, job: Queued): void {
  const slot: Slot = {};
  inFlight.set(key, slot);
  atomicWriteMetrics.cycles++;
  writeOnce(key, job.data, job.options, slot).then(
    () => { for (const waiter of job.waiters) waiter.resolve(); },
    error => { for (const waiter of job.waiters) waiter.reject(error); }
  ).finally(() => {
    const next = slot.next;
    if (next) startCycle(key, next);
    else inFlight.delete(key);
  });
}

/**
 * Replace `targetPath` with `data`: unique temporary file, fsync, rename with retry. Concurrent calls for one path
 * coalesce: while a write is in flight, later calls replace each other's queued content, and every caller whose
 * content was written or superseded resolves when the cycle that wrote the newest content finishes.
 */
export function atomicWriteFile(targetPath: string, data: Content, options: AtomicWriteOptions = {}): Promise<void> {
  const key = resolve(targetPath);
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const waiter: Waiter = { resolve: resolvePromise, reject: rejectPromise };
    const slot = inFlight.get(key);
    if (!slot) { startCycle(key, { data, options, waiters: [waiter] }); return; }
    if (slot.next) { slot.next.data = data; slot.next.options = options; slot.next.waiters.push(waiter); atomicWriteMetrics.coalesced++; }
    else slot.next = { data, options, waiters: [waiter] };
  });
}

/** Whether an asynchronous write of this path is in flight or queued (diagnostics and tests). */
export function atomicWritePending(targetPath: string): boolean { return inFlight.has(resolve(targetPath)); }

/**
 * The synchronous counterpart of atomicWriteFile, for callers that must not yield (shutdown, sync APIs). Its content is
 * newer than that of every asynchronous write asked for before it, so none of those lands after it.
 */
export function atomicWriteFileSync(targetPath: string, data: string | Buffer, options: AtomicWriteSyncOptions = {}): void {
  const ops = options.fsOps ?? nodeSyncOps;
  const resolved = resolve(targetPath);
  ops.mkdirSync(dirname(resolved), { recursive: true });
  const temporary = temporaryFor(resolved);
  let renamed = false;
  try {
    const fd = ops.openSync(temporary, 'wx', options.mode);
    try {
      ops.writeFileSync(fd, data);
      ops.fsyncSync(fd);
    } finally { ops.closeSync(fd); }
    const replace = displacesOnWindows(options) ? () => replaceDisplacingSync(temporary, resolved) : () => ops.renameSync(temporary, resolved);
    withRetrySync(replace, options);
    renamed = true;
    const slot = inFlight.get(resolved), older = slot?.next;
    if (slot) { slot.outdated = true; slot.next = undefined; }
    for (const waiter of older?.waiters ?? []) waiter.resolve();
  } finally {
    if (!renamed) { try { ops.unlinkSync(temporary); } catch { /* never created or already gone */ } }
  }
}
