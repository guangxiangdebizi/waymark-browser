import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WaymarkError } from '../errors.js';

/**
 * One Waymark process (or one engine shard) per browser profile directory (issue #10). Two Chromium instances on one
 * userData directory corrupt it, and Chromium's own SingletonLock hands the second launch to the first process instead
 * of failing. The lock is a file created with O_CREAT | O_EXCL ('wx'), so acquiring it is atomic with no file move involved.
 */
export const LOCK_FILE = 'waymark-userdata.lock';

export interface UserDataLockInfo {
  token: string;
  pid: number;
  processStartTime: string | number;
  startedAt: string;
  role?: 'control' | 'shard';
  shardId?: number;
  port?: number;
}

export interface UserDataLockHandle {
  readonly dir: string;
  readonly lockFile: string;
  readonly info: UserDataLockInfo;
  release(): void;
}

export type UserDataLockMeta = { role?: 'control' | 'shard'; shardId?: number; port?: number };

/** Locks this process holds, by canonical directory: a second runtime in the same process is refused too. */
const activeLocks = new Map<string, UserDataLockInfo>();

/** When a process started, so a PID the OS reused after a crash is not taken for the lock's holder. '' if unknown. */
export function readProcessStartTime(pid: number): string | number {
  if (process.platform !== 'linux') return '';
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name (field 2) may hold spaces and parentheses; the fields after its closing ')' are fixed.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19] ?? '';
  } catch { return ''; }
}

/** Whether the process named in a lock file still runs (and is the same process, where the OS tells start times). */
export function isLockHolderAlive(info: Pick<UserDataLockInfo, 'pid' | 'processStartTime'>): boolean {
  if (!Number.isInteger(info.pid) || info.pid <= 0) return false;
  if (info.pid !== process.pid) {
    try { process.kill(info.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  }
  const recorded = info.processStartTime;
  if (recorded === '' || recorded === undefined || recorded === null) return true;
  const current = readProcessStartTime(info.pid);
  return current === '' || String(current) === String(recorded);
}

function canonical(userDataDir: string): string {
  mkdirSync(userDataDir, { recursive: true });
  return realpathSync(userDataDir);
}

function readLock(lockFile: string): UserDataLockInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8')) as UserDataLockInfo;
    return parsed && typeof parsed.pid === 'number' ? parsed : undefined;
  } catch { return undefined; }
}

function inUse(dir: string, holder: Pick<UserDataLockInfo, 'pid' | 'startedAt'>): WaymarkError {
  return new WaymarkError('USAGE',
    `userData directory "${dir}" is already in use by Waymark (PID ${holder.pid}, started ${holder.startedAt}). Stop the running instance or configure a separate browser.userDataDir.`,
    { userDataDir: dir, holderPid: holder.pid, startedAt: holder.startedAt });
}

function writeExclusive(lockFile: string, info: UserDataLockInfo): boolean {
  let fd: number;
  try { fd = openSync(lockFile, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify(info));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return true;
}

function unlinkIfOurs(lockFile: string, token: string): void {
  if (readLock(lockFile)?.token !== token) return;
  try { unlinkSync(lockFile); } catch { /* already gone */ }
}

/**
 * Take the directory's lock or throw WaymarkError('USAGE') naming the directory and the holder. A lock whose holder
 * is gone (crash, kill, reboot) is reclaimed. release() frees it; the process's exit frees it too.
 */
export function acquireUserDataLock(userDataDir: string, meta: UserDataLockMeta = {}): UserDataLockHandle {
  const dir = canonical(userDataDir);
  const lockFile = join(dir, LOCK_FILE);
  const local = activeLocks.get(dir);
  if (local) throw inUse(dir, local);
  const info: UserDataLockInfo = {
    token: randomUUID(), pid: process.pid, processStartTime: readProcessStartTime(process.pid), startedAt: new Date().toISOString(),
    ...(meta.role ? { role: meta.role } : {}), ...(meta.shardId !== undefined ? { shardId: meta.shardId } : {}), ...(meta.port !== undefined ? { port: meta.port } : {})
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (writeExclusive(lockFile, info)) return handle(dir, lockFile, info);
    const existing = readLock(lockFile);
    if (existing && isLockHolderAlive(existing)) throw inUse(dir, existing);
    try { unlinkSync(lockFile); } catch { /* another process reclaimed it first */ }
  }
  const holder = readLock(lockFile);
  throw inUse(dir, holder ?? { pid: -1, startedAt: 'unknown' });
}

/** One exit listener for all locks of the process (one per profile would trip the max-listeners warning). */
const exitCleanups = new Map<string, () => void>();
const cleanupOnExit = () => { for (const cleanup of exitCleanups.values()) cleanup(); exitCleanups.clear(); };

function handle(dir: string, lockFile: string, info: UserDataLockInfo): UserDataLockHandle {
  activeLocks.set(dir, info);
  let released = false;
  if (!exitCleanups.size) process.once('exit', cleanupOnExit);
  exitCleanups.set(info.token, () => unlinkIfOurs(lockFile, info.token));
  return {
    dir, lockFile, info,
    release() {
      if (released) return;
      released = true;
      exitCleanups.delete(info.token);
      if (!exitCleanups.size) process.removeListener('exit', cleanupOnExit);
      if (activeLocks.get(dir)?.token === info.token) activeLocks.delete(dir);
      unlinkIfOurs(lockFile, info.token);
    }
  };
}

/** Whether this process holds the lock of a directory (for diagnostics and tests). */
export function holdsUserDataLock(userDataDir: string): boolean {
  try { return activeLocks.has(realpathSync(userDataDir)); } catch { return false; }
}
