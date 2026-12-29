import type { AppDetailsOptions, BrowserWindow } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

export const WINDOWS_APP_ID = 'Waymark.Browser';
export const INPROCESS_FLAG = '--waymark-inprocess';
const PORT_FLAG = '--waymark-port';
const CONFIG_FLAG = '--waymark-config';
const DATA_FLAG = '--waymark-data';
/** An instance in its own folder under ~/.waymark, by its port alone. */
const INSTANCE_FLAG = '--waymark-instance';
/** Closes the Waymark on this data instead of starting one: the installer, before it changes or removes files. */
export const QUIT_FLAG = '--waymark-quit';
const DEFAULT_CONFIG = './config/electron.json';

export interface WaymarkLaunchFlags {
  inProcess: boolean;
  port?: number;
  configPath?: string;
  /** The folder of an installed Waymark: its config.json, made at the first start, and its data (newData.ts). */
  dataFolder?: string;
}

export interface WindowsTaskbarOptions {
  platform: NodeJS.Platform;
  dataFolder?: string;
  inProcess: boolean;
  execPath: string;
  appRoot: string;
  entryScript?: string;
  port?: number;
  configPath?: string;
  iconPath?: string;
  /** The window stands with those of the other Waymarks of this computer (windowsShortcuts.ts standsWithOthers). */
  withOthers?: boolean;
}

function readFlagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length) || undefined;
    if (arg === name && i + 1 < argv.length && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  }
  return undefined;
}

function parsePort(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : undefined;
}

export function parseWaymarkLaunchFlags(
  argv: readonly string[],
  envMap: Record<string, string | undefined> = process.env,
  userHome = homedir()
): WaymarkLaunchFlags {
  const instance = parsePort(readFlagValue(argv, INSTANCE_FLAG)), ownFile = instance === undefined ? undefined : instanceConfig(instance, userHome);
  const inProcess = envMap.WAYMARK_INPROCESS === '1' || argv.includes(INPROCESS_FLAG) || instance !== undefined;
  const port = parsePort(envMap.WAYMARK_PORT ?? envMap.AGENT_BROWSER_PORT ?? readFlagValue(argv, PORT_FLAG)) ?? instance;
  const named = (envMap.WAYMARK_CONFIG ?? envMap.AGENT_BROWSER_CONFIG ?? readFlagValue(argv, CONFIG_FLAG) ?? ownFile)?.trim() || undefined;
  const dataFolder = named ? undefined : readFlagValue(argv, DATA_FLAG);
  const configPath = named ?? (dataFolder && join(dataFolder, 'config.json'));
  return { inProcess, ...(port !== undefined ? { port } : {}), ...(configPath ? { configPath } : {}), ...(dataFolder ? { dataFolder } : {}) };
}

/**
 * Honour CLI launch flags (`--waymark-inprocess`, `--waymark-port`, `--waymark-config`) so a Windows taskbar
 * relaunch works without a parent Node/Python launcher setting WAYMARK_* environment variables.
 */
export function applyWaymarkLaunchFlags(
  argv: readonly string[],
  envMap: Record<string, string | undefined> = process.env
): WaymarkLaunchFlags {
  const flags = parseWaymarkLaunchFlags(argv, envMap);
  if (flags.inProcess && !envMap.WAYMARK_INPROCESS) envMap.WAYMARK_INPROCESS = '1';
  if (flags.port !== undefined && !envMap.WAYMARK_PORT && !envMap.AGENT_BROWSER_PORT) envMap.WAYMARK_PORT = String(flags.port);
  if (flags.configPath && !envMap.WAYMARK_CONFIG && !envMap.AGENT_BROWSER_CONFIG) envMap.WAYMARK_CONFIG = flags.configPath;
  return flags;
}

/** Quote one argument for Windows CreateProcess / CommandLineToArgvW. */
export function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += '\\'.repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  return out + '\\'.repeat(backslashes * 2) + '"';
}

function pathApi(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : posix;
}

/** Where scripts/upgrade_windows.py keeps the settings of an instance. */
const instanceConfig = (port: number, userHome: string, platform: NodeJS.Platform = process.platform) => pathApi(platform).join(userHome, '.waymark', 'instances', String(port), 'config.json');

function normalizePathKey(value: string, platform: NodeJS.Platform): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isDefaultElectronConfig(configPath: string | undefined, appRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!configPath) return true;
  const p = pathApi(platform);
  const resolved = p.resolve(appRoot, configPath);
  const expected = p.resolve(appRoot, DEFAULT_CONFIG);
  return normalizePathKey(resolved, platform) === normalizePathKey(expected, platform);
}

/**
 * Stable Windows AppUserModelID: defaults to `Waymark.Browser`, and isolates custom-port / custom-config instances
 * (such as isolated test runs) so they never hijack the primary pinned taskbar icon.
 */
export function windowsAppUserModelId(options: { port?: number; configPath?: string; appRoot: string; platform?: NodeJS.Platform }): string {
  const platform = options.platform ?? 'win32';
  const customConfig = !isDefaultElectronConfig(options.configPath, options.appRoot, platform);
  const parts = [WINDOWS_APP_ID];
  if (options.port !== undefined) parts.push(`p${options.port}`);
  if (customConfig && options.configPath) {
    const key = normalizePathKey(pathApi(platform).resolve(options.appRoot, options.configPath), platform);
    parts.push(createHash('sha256').update(key).digest('hex').slice(0, 8));
  }
  return parts.join('.');
}

/**
 * The windows of the Waymarks of one computer are one icon on the taskbar (#338). A test run is not among them. One that
 * has an icon of its own keeps it: an installation, or one whose window a person pinned.
 */
export function oneTaskbarIcon({ ownId, port, instances, installed, pinned }: { ownId: string; port: number; instances: readonly number[]; installed: boolean; pinned: readonly string[] }): boolean {
  return instances.includes(port) && !installed && !pinned.includes(ownId);
}

/**
 * What starts this Waymark again: the arguments of its executable. Windows keeps no more than 255 characters of the
 * command for a taskbar icon and drops a longer one without a word; the icon then opened an empty Electron window. An
 * instance in its own folder is therefore named by its port.
 */
export function startArguments(options: Omit<WindowsTaskbarOptions, 'inProcess' | 'execPath'>, userHome = homedir()): string[] {
  const p = pathApi(options.platform), script = options.entryScript ?? p.join(options.appRoot, 'dist', 'app', 'electron-main.js');
  if (options.port !== undefined && options.configPath && !options.dataFolder
    && normalizePathKey(p.resolve(options.appRoot, options.configPath), options.platform) === normalizePathKey(instanceConfig(options.port, userHome, options.platform), options.platform)) {
    return [script, `${INSTANCE_FLAG}=${options.port}`];
  }
  const args = [script, INPROCESS_FLAG];
  if (options.port !== undefined) args.push(`${PORT_FLAG}=${options.port}`);
  if (options.dataFolder) args.push(`${DATA_FLAG}=${options.dataFolder}`);
  else if (options.configPath && !isDefaultElectronConfig(options.configPath, options.appRoot, options.platform)) args.push(`${CONFIG_FLAG}=${p.resolve(options.appRoot, options.configPath)}`);
  return args;
}

/** Both NSIS and the taskbar quote whole arguments, including the flag when its value contains spaces. */
export const shortcutArguments = (args: string): string[] =>
  (args.match(/"[^"]*"|\S+/g) ?? []).map(arg => arg.replace(/^"|"$/g, ''));

/** The settings that an icon with these arguments starts Waymark with, read as Waymark itself does. Undefined: it names none. */
export const settingsOfIcon = (args: string, userHome = homedir()): string | undefined =>
  parseWaymarkLaunchFlags(shortcutArguments(args), {}, userHome).configPath;

/**
 * Windows taskbar pinning metadata (`PKEY_AppUserModel_RelaunchCommand` etc.). Without this, pinning the unbundled
 * `electron.exe` drops the `dist/app/electron-main.js` entry argument and relaunches Electron's blank welcome screen.
 */
export function windowsTaskbarDetails(options: WindowsTaskbarOptions): AppDetailsOptions | undefined {
  if (options.platform !== 'win32' || !options.inProcess) return undefined;
  const p = pathApi(options.platform);
  // The id of the window decides where the taskbar puts it. The id of the process stays its own: Windows brings the click
  // on a notification back by it (#338).
  const appId = options.withOthers ? WINDOWS_APP_ID : windowsAppUserModelId(options);
  const bundledIcon = p.join(options.appRoot, 'dist', 'app', 'icon.ico');
  const appIconPath = options.iconPath ?? (existsSync(bundledIcon) ? bundledIcon : options.execPath);
  return {
    appId,
    appIconPath,
    appIconIndex: 0,
    relaunchCommand: [options.execPath, ...startArguments(options)].map(quoteWindowsArg).join(' '),
    relaunchDisplayName: 'Waymark',
  };
}

export function applyWindowsTaskbarDetails(win: Pick<BrowserWindow, 'setAppDetails'>, options: WindowsTaskbarOptions): boolean {
  const details = windowsTaskbarDetails(options);
  if (!details) return false;
  try {
    win.setAppDetails(details);
    return true;
  } catch {
    return false;
  }
}
