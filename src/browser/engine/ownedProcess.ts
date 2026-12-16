import { execFile, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

function exited(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return true;
  try { process.kill(proc.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Only the process group we created. A stale profile file is never proof of PID ownership. */
export async function stopOwnedBrowser(proc?: ChildProcess, graceful = false): Promise<void> {
  if (!proc?.pid) return;
  if (process.platform === 'win32') {
    if (graceful) for (let n = 0; n < 20 && !exited(proc); n++) await sleep(50);
    if (exited(proc)) return;
    await promisify(execFile)('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
      .catch(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); });
  } else {
    try { process.kill(-proc.pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  for (let n = 0; n < 100 && !exited(proc); n++) await sleep(50);
  if (!exited(proc)) throw new Error('Browser process did not exit');
}
