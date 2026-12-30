import type { ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { host } from '../../platform.js';

const owners = new WeakMap<object, { pid: number; disconnected?: () => boolean }>();
/** The browser process behind a context: the root of the process tree whose memory is the profile's (#100). */
export function noteBrowserPid(context: object, pid: number | undefined, disconnected?: () => boolean): void {
  if (pid) owners.set(context, { pid, disconnected });
}
export const browserPidOf = (context: object): number | undefined => owners.get(context)?.pid;

/**
 * A browser process this Waymark started, or took over from the one before it. Only a process we started tells its exit
 * code. One that is not our child says with `runs` whether it still runs, and with `holds` whether it still has its files.
 */
export type OwnedProcess = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'> & { runs?(): boolean; holds?(): boolean };

/** Still runs. A number alone does not say so: on Linux a killed browser keeps it for a moment, just when its connection closes (#336). */
const answers = (pid: number) => { try { process.kill(pid, 0); return !host.hasEnded(pid); } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; } };
/** Node has said how it ended: the exit code or the signal is known, and its files are free. */
const reported = (proc: OwnedProcess) => proc.exitCode !== null || proc.signalCode !== null;
/** Nothing of it runs any more. Windows says so when a process begins to end; it can hold its files for seconds after that (#214). */
const stopped = (proc: OwnedProcess) => reported(proc) || !proc.pid || !(proc.runs ? proc.runs() : answers(proc.pid));
const settled = (proc: OwnedProcess) => reported(proc) || !proc.pid || Boolean(proc.runs) && stopped(proc) && !proc.holds?.();

/** Loss of our browser session can precede the OS releasing its PID. Never treat that as proof its files are free. */
export function browserEnded(context: object): boolean {
  const owner = owners.get(context);
  return !!owner && (owner.disconnected?.() === true || !answers(owner.pid));
}

/** How often a running browser is looked at. One look takes a few microseconds. */
const LOOK_MS = 500;
/**
 * Tells once that a process has stopped. Its connections do not say so: Windows closes them when the last thread has ended,
 * which took 10 s after one kill on a busy computer and more than a minute after another (#283).
 */
export function onStopped(proc: OwnedProcess, tell: () => void): () => void {
  if (!proc.pid) return () => undefined;
  const timer = setInterval(() => { if (stopped(proc)) { clearInterval(timer); tell(); } }, LOOK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

const STEP_MS = 50;
async function until(done: () => boolean, ms: number): Promise<void> { for (const end = Date.now() + ms; !done() && Date.now() < end;) await sleep(STEP_MS); }

/** How long a browser may take that was not asked over DevTools. */
const GRACE_MS = 3000;
/** One that is closing writes what it holds first. Mostly it is done in half a second; on a busy computer it took over three. */
export const CLOSING_MS = 10_000;
const KILL_MS = 5000;
/**
 * From the moment a process stops to its real end, when its files are free and its exit code is known. Nothing after a
 * normal close; after a kill 3 s in the middle and 14 s at most (42 kills of Chrome, three at a time, Windows 11, 16 GB).
 */
const END_MS = 30_000;
/** The longest that ending a browser takes. */
export const EXIT_MS = CLOSING_MS + KILL_MS + END_MS;

/**
 * Only the process group we created. A stale profile file is never proof of PID ownership. When this returns, the files
 * of the browser are free and the exit code of a process we started is known, unless the system is later than END_MS.
 */
export async function stopOwnedBrowser(proc?: OwnedProcess, graceful = false, graceMs = GRACE_MS): Promise<void> {
  if (!proc?.pid) return;
  // Asked to close, it still writes: cookies of the last half minute are in no file yet, and killing it loses them.
  if (graceful) await until(() => stopped(proc), graceMs);
  if (host.id !== 'win32') await host.killProcessTree(proc.pid);
  else if (!stopped(proc)) await host.killProcessTree(proc.pid).catch(() => { if (!reported(proc)) proc.kill(); });
  await until(() => stopped(proc), KILL_MS);
  if (!stopped(proc)) throw new Error('Browser process did not exit');
  await until(() => settled(proc), END_MS);
}

/** Ends a browser the ordinary way, so that what it holds is written; it is gone much sooner than after a kill, too. */
export async function askToClose(port: number): Promise<void> {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(ASK_MS) })).json() as { webSocketDebuggerUrl: string };
  await new Promise<void>(resolve => {
    const socket = new WebSocket(webSocketDebuggerUrl), done = () => { clearTimeout(timer); socket.close(); resolve(); }, timer = setTimeout(done, ASK_MS);
    socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'Browser.close' })));
    for (const event of ['message', 'close', 'error']) socket.addEventListener(event, done);
  });
}
const ASK_MS = 3000;

/** The browser each folder had last. The next one there finds locked files, or hangs on them, while that one is still ending. */
const lastIn = new Map<string, OwnedProcess>();
export function noteFolder(userDir: string, proc: OwnedProcess): void { lastIn.set(userDir, proc); }
export async function folderFree(userDir: string): Promise<void> {
  const proc = lastIn.get(userDir);
  if (proc) await until(() => settled(proc), EXIT_MS);
}

/**
 * Whether a browser that is gone closed the ordinary way. Its exit code says so; without one (it was not our
 * child, or the system is late), the browser's own record does: Chrome writes "Crashed" into the profile it opens and "Normal" when it has
 * closed it. A record from before `since` is about an earlier time.
 */
export function endedCleanly(proc: OwnedProcess | undefined, userDir: string, since: number): boolean {
  if (proc && reported(proc)) return proc.exitCode === 0;
  const file = join(userDir, 'Default', 'Preferences');
  try { return statSync(file).mtimeMs >= since && (JSON.parse(readFileSync(file, 'utf8')) as { profile?: { exit_type?: string } }).profile?.exit_type === 'Normal'; }
  catch { return false; }
}
