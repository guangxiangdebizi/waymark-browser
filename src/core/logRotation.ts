import { copyFileSync, existsSync, fstatSync, rmSync, statSync, truncateSync } from 'node:fs';
import { atomicRenameSync } from './atomicWrite.js';

export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_KEEP = 3;
const LOOK_EVERY_MS = 10 * 60_000;

/**
 * Move a log that is over the limit to `<file>.1`, older ones on to `.2` and `.3`, and empty the file itself. It is
 * copied and emptied, not renamed: this process and its browser helpers hold it open and go on writing to it.
 */
export function rotateLog(file: string, maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP): boolean {
  if (!existsSync(file) || statSync(file).size < maxBytes) return false;
  rmSync(`${file}.${keep}`, { force: true });
  for (let n = keep - 1; n >= 1; n--) if (existsSync(`${file}.${n}`)) atomicRenameSync(`${file}.${n}`, `${file}.${n + 1}`);
  copyFileSync(file, `${file}.1`);
  truncateSync(file, 0);
  return true;
}

/** Whether standard output of this process is that file: another instance's log is not ours to empty. */
export function writesTo(file: string, fd = 1): boolean {
  try {
    const own = fstatSync(fd, { bigint: true }), named = statSync(file, { bigint: true });
    return own.isFile() && own.ino === named.ino && own.dev === named.dev;
  } catch { return false; }
}

/**
 * Keep the log that `waymark start` opened for this app within its limit while the app runs (#89). `waymark start` names
 * the file only when it could open it so that every write goes to its end, also after it was emptied (cli app_log.py).
 */
export function keepLogInLimits(file = process.env.WAYMARK_LOG_FILE): NodeJS.Timeout | undefined {
  if (!file || !writesTo(file)) return undefined;
  const look = () => { try { rotateLog(file); } catch (error) { console.warn('Waymark: the log was not rotated:', error instanceof Error ? error.message : error); } };
  look();
  return setInterval(look, LOOK_EVERY_MS).unref();
}
