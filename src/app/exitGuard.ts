import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserDataLockInfo } from '../core/userDataLock.js';

/** Time to close in, as `waymark stop` gives it. After that the process is ended, so that its files are free. */
export const CLOSES_WITHIN_MS = 20_000;
/** Time for what Chromium does last, once the data is closed: usually well under a second. Shorter than what anybody waits (`waymark stop` 20 s, the installer and an upgrade 60 s), so none of them gives up on it. */
const ENDS_WITHIN_MS = 15_000;

/** The compiled entry beside this module, or the source one when Waymark itself runs from src/. */
function entry(): string[] {
  const here = dirname(fileURLToPath(import.meta.url)), compiled = join(here, 'exitGuardEntry.js');
  return existsSync(compiled) ? [compiled] : ['--import', 'tsx', join(here, 'exitGuardEntry.ts')];
}

/**
 * Called when the data is closed and only Chromium's own end is left. It waits there for tasks that have begun, and one
 * that stands in a call to the system never ends: Windows holds the request for a passkey on a locked computer, shows
 * nothing and does not let it be taken back. Such a process keeps the files of its folder, and whoever waits for its end,
 * an upgrade or the installer, waits in vain. No JavaScript of this process runs by then, so another one looks on (#396).
 */
export function endIfItHangs({ pid, startedAt }: Pick<UserDataLockInfo, 'pid' | 'startedAt'>, within = ENDS_WITHIN_MS): void {
  // Its one line goes where this process writes. A Waymark whose guard does not start closes as before.
  spawn(process.execPath, [...entry(), String(pid), startedAt, String(within)], {
    stdio: ['ignore', 'ignore', 'inherit'], detached: true, windowsHide: true,
    env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
  }).on('error', () => undefined).unref();
}
