import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WaymarkError } from '../errors.js';
import { host, type HostPlatform, type ProcessFacts } from './platform/index.js';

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
export const readProcessStartTime = (pid: number): string => host.processStartToken(pid);

/**
 * How much later than its lock a process may seem to have started and still be the one that wrote it: macOS tells whole
 * seconds. A number that was given out again belongs to a process that started after the holder ended.
 */
const START_TOLERANCE_MS = 2000;
/** A running holder is asked about once in this time: the secret store tries its lock every 25 ms, and asking takes up to a second. */
const VERDICT_MS = 5000;
let verdict: { key: string; until: number; holder: LockHolder } | undefined;

type LockRecord = Pick<UserDataLockInfo, 'pid' | 'processStartTime'> & Partial<Pick<UserDataLockInfo, 'startedAt' | 'token'>>;
export interface LockHolder { alive: boolean; facts?: ProcessFacts }

function answers(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Whether these facts are those of the process that wrote the lock. What the system does not tell counts for the holder. */
function wroteLock(facts: ProcessFacts, record: LockRecord): boolean {
  const recorded = String(record.processStartTime ?? '');
  if (recorded && facts.startToken) return facts.startToken === recorded;
  const written = Date.parse(record.startedAt ?? '');
  return !(facts.startedAt !== undefined && facts.startedAt > written + START_TOLERANCE_MS);
}

/** The process named in a lock file: whether it still runs and is the one that wrote it (#119). Reads its start only when some process has the number. */
export function lockHolder(record: LockRecord, platform: HostPlatform = host, now = Date.now()): LockHolder {
  if (!Number.isInteger(record.pid) || record.pid <= 0 || !answers(record.pid)) return { alive: false };
  const written = Date.parse(record.startedAt ?? '');
  // A lock this young cannot have outlived its holder and seen the number given out again.
  if (!record.processStartTime && now >= written && now - written < START_TOLERANCE_MS) return { alive: true };
  const key = `${platform.id}:${record.pid}:${record.token ?? ''}:${record.startedAt ?? ''}`;
  if (record.token && verdict?.key === key && now < verdict.until) return verdict.holder;
  const facts = record.pid === process.pid
    ? { startToken: platform.processStartToken(process.pid), startedAt: Math.round(Date.now() - process.uptime() * 1000) }
    : platform.describeProcess(record.pid);
  if (facts === 'gone') return { alive: false };
  const holder = { alive: !facts || wroteLock(facts, record), ...(facts ? { facts } : {}) };
  if (holder.alive) verdict = { key, until: now + VERDICT_MS, holder };
  return holder;
}

/** Whether the process named in a lock file still runs and is the same process. */
export const isLockHolderAlive = (record: LockRecord): boolean => lockHolder(record).alive;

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

/** What the lock file of a folder says now; whether that process still runs is for lockHolder() to find out. */
export const readUserDataLock = (userDataDir: string): UserDataLockInfo | undefined => readLock(join(userDataDir, LOCK_FILE));

function inUse(dir: string, holder: Pick<UserDataLockInfo, 'pid' | 'startedAt'>, facts?: ProcessFacts): WaymarkError {
  const since = facts?.startedAt === undefined ? undefined : new Date(facts.startedAt).toISOString();
  const process = [facts?.command, since && `running since ${since}`].filter(Boolean).join(', ');
  return new WaymarkError('USAGE',
    `userData directory "${dir}" is already in use by Waymark (PID ${holder.pid}, started ${holder.startedAt}). ${process ? `That process is: ${process}. ` : ''}Nothing was started or changed. Stop the running instance or configure a separate browser.userDataDir.`,
    { userDataDir: dir, holderPid: holder.pid, startedAt: holder.startedAt, holderCommand: facts?.command, holderProcessStartedAt: since });
}

/** The holder is gone but its lock file cannot be removed (#132): not "in use", and only the owner can fix it. */
function staleLock(lockFile: string, holder: UserDataLockInfo | undefined, code = 'unknown'): WaymarkError {
  return new WaymarkError('USAGE',
    `Waymark cannot remove the stale lock file "${lockFile}" (${code}). ${holder ? `PID ${holder.pid}, which made it, no longer runs. ` : ''}It may belong to another user or to a Waymark started as administrator. Delete the file, or start Waymark the same way as before.`,
    { lockFile, errno: code, holderPid: holder?.pid, staleLock: true });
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
    const holder = existing && lockHolder(existing);
    if (existing && holder?.alive) throw inUse(dir, existing, holder.facts);
    try { unlinkSync(lockFile); }
    catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT') throw staleLock(lockFile, existing, code); // ENOENT: another process reclaimed it first
    }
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
