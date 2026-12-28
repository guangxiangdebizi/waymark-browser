import { app } from 'electron';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireUserDataLock, fromRoot, loadConfig } from '../config.js';
import { openStores } from '../core/state/start.js';
import { lockHolder, readUserDataLock, type UserDataLockHandle } from '../core/userDataLock.js';
import { listenDuringStartup, type StartupListener } from '../http/startupListener.js';
import { host } from '../platform.js';
import type { AppConfig } from '../types.js';
import { CLOSES_WITHIN_MS } from './exitGuard.js';
import { makeDataFolder } from './newData.js';
import { followRun } from './runOwner.js';
import { programName } from './windowsShortcuts.js';
import { applyWaymarkLaunchFlags, QUIT_FLAG, windowsAppUserModelId, type WaymarkLaunchFlags } from './windowsTaskbar.js';

/**
 * What a start of the desktop needs before anything else is loaded: its settings, the data folder to itself, and its
 * port. One Waymark runs per data folder (#246). The lock file in the folder says whose it is; Chromium's own lock only
 * carries the wish of a second start to the first, whose window then comes forward.
 */
export interface Claim { config: AppConfig; appRoot: string; launchFlags: WaymarkLaunchFlags; userDataLock: UserDataLockHandle; listener?: StartupListener }
let claim: Claim | undefined;
let config: AppConfig | undefined;

/** The claim of this process, for the modules that load after it was made. */
export function claimed(): Claim {
  if (!claim) throw new Error('The desktop starts at electron-main.ts, which claims the data folder first.');
  return claim;
}
export const uiLanguage = (): string | undefined => config?.uiLanguage;

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
/**
 * How long a start waits for a Waymark on the same data that lives but does not answer, because it is closing or still
 * loading. An upgrade gives a closing Waymark the same minute. WAYMARK_START_WAIT_SECONDS sets another.
 */
const waitSeconds = () => { const own = Number(process.env.WAYMARK_START_WAIT_SECONDS); return process.env.WAYMARK_START_WAIT_SECONDS && own >= 0 ? own : 60; };
/** For the process that has just given its lock file back to end. */
const MARK_GOES_MS = 5000;

async function answers(host: string, port: number | undefined): Promise<boolean> {
  if (!port) return false;
  try {
    const response = await fetch(`http://${host === '::1' ? '[::1]' : host}:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
    return typeof (await response.json() as { state?: unknown }).state === 'string';
  } catch { return false; }
}

/** The folder's lock, or undefined when a running Waymark took over what this start was for. */
async function takeFolder({ server, browser }: AppConfig, unattended: boolean): Promise<UserDataLockHandle | undefined> {
  const until = Date.now() + waitSeconds() * 1000, folder = fromRoot(browser.userDataDir);
  for (;;) {
    // Asked over its port first: to Chromium a process that is busy loading looks hung, and a second start ends a hung one.
    const there = await answers(server.host, readUserDataLock(folder)?.port);
    // No person looks for the window of an unattended start; whoever started it hears who is there.
    if (there && !unattended) {
      if (!app.requestSingleInstanceLock()) return undefined;
      app.releaseSingleInstanceLock(); // a server, or a Waymark from before this: no window comes when it is asked
    }
    try { return acquireUserDataLock(folder, { role: 'control', port: server.port }); }
    catch (error) {
      const { data } = error as { data?: { holderPid?: number; staleLock?: boolean; silent?: boolean } };
      if (there || !data?.holderPid || data.staleLock) throw error;
      if (Date.now() >= until) { data.silent = true; throw error; }
      await sleep(250);
    }
  }
}

async function closeRunning({ server, browser }: AppConfig): Promise<void> {
  const holder = readUserDataLock(fromRoot(browser.userDataDir)), runs = () => { try { process.kill(holder!.pid, 0); return true; } catch { return false; } };
  if (!holder || !lockHolder(holder).alive) return;
  const until = Date.now() + CLOSES_WITHIN_MS;
  for (let asked = false; runs() && Date.now() < until; await sleep(100)) {
    if (asked || !await answers(server.host, holder.port)) continue;
    asked = true;
    if (!app.requestSingleInstanceLock({ close: true })) continue;
    app.releaseSingleInstanceLock();
    break; // it has no window that could be asked
  }
  if (runs()) await host.killProcessTree(holder.pid);
}

/**
 * Takes Chromium's own lock, by which a second start finds this one. On Windows it is a file that the process before this
 * one keeps open until the last of it is gone, which after a forced end can take a while. Until then its databases are
 * locked as well, so this start waits. Elsewhere the lock names a computer and a process. The lock file of Waymark has
 * decided by then, so what is left is a mark from another computer, or from a container that was killed.
 */
async function becomeReachable(before: number | undefined, folder: string): Promise<void> {
  const windows = process.platform === 'win32', until = Date.now() + (windows ? waitSeconds() * 1000 : MARK_GOES_MS);
  while (!app.requestSingleInstanceLock()) {
    if (Date.now() >= until) {
      if (windows) throw Object.assign(new Error(`The files in "${folder}" are still held by the process that used them before${before ? ` (PID ${before})` : ''}.`), { data: { holderPid: before, silent: true } });
      console.warn('Waymark: a second start cannot bring this window forward; Chromium takes this data folder for one in use on another computer.');
      return;
    }
    await sleep(100);
  }
}

/** The port, before anything that takes long is loaded. An error that comes later ends the process as before. */
function listen(config: AppConfig, fail: (error: unknown) => void): Promise<StartupListener> {
  return new Promise((done, reject) => {
    let listening = false;
    const listener = listenDuringStartup(config.server, error => {
      if (listening) fail(error);
      else reject(Object.assign(error, { configFile: resolve(process.env.WAYMARK_CONFIG!) }));
    }, () => { listening = true; done(listener); });
  });
}

/** False when nothing is left to start: a Waymark that runs answers for this start, or it was to be closed and is. */
export async function claimStart({ unattended, fail }: { unattended: boolean; fail: (error: unknown) => void }): Promise<boolean> {
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (!existsSync(resolve('config', 'default.json')) && existsSync(join(appRoot, 'config', 'default.json'))) process.chdir(appRoot);
  const launchFlags = applyWaymarkLaunchFlags(process.argv, process.env);
  if (process.platform === 'win32') {
    app.setAppUserModelId(windowsAppUserModelId({ ...launchFlags, appRoot }));
    // Only here: on macOS and Linux the system's key store files the keys of stored secrets under this name.
    app.setName(programName({ appRoot }));
  }
  const quit = process.argv.includes(QUIT_FLAG);
  if (launchFlags.dataFolder && !existsSync(launchFlags.configPath!)) {
    if (quit) return false;
    await makeDataFolder(launchFlags.dataFolder);
  }
  process.env.WAYMARK_CONFIG ??= process.env.AGENT_BROWSER_CONFIG ?? './config/electron.json';
  config = followRun(loadConfig('desktop', { systemLanguage: app.getPreferredSystemLanguages()[0] }), () => app.quit());
  app.setPath('userData', fromRoot(config.browser.userDataDir));
  if (quit) { await closeRunning(config); return false; }
  const folder = fromRoot(config.browser.userDataDir), before = readUserDataLock(folder)?.pid, userDataLock = await takeFolder(config, unattended);
  if (!userDataLock) return false;
  await becomeReachable(before, folder);
  // Sealed secrets without their key stop the start here, before anything could replace them (#113).
  for (const line of openStores(config)) console.log(line);
  if (launchFlags.inProcess) rmSync(join(app.getPath('userData'), 'DevToolsActivePort'), { force: true });
  claim = { config, appRoot, launchFlags, userDataLock, ...(launchFlags.inProcess ? { listener: await listen(config, fail) } : {}) };
  return true;
}
