import { app, shell } from 'electron';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { atomicRename } from '../core/atomicWrite.js';
import { instancePorts } from '../core/instances.js';
import { isDefaultElectronConfig, oneTaskbarIcon, quoteWindowsArg, settingsOfIcon, startArguments, windowsAppUserModelId, type WindowsTaskbarOptions } from './windowsTaskbar.js';
import { belongsToInstallation, isEmptyElectronShortcut, isManagedShortcut } from './windowsShortcutOwnership.js';

type Start = Omit<WindowsTaskbarOptions, 'inProcess' | 'execPath'>;
const PROGRAMS = 'Microsoft/Windows/Start Menu/Programs', PINNED = 'Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar';

/** The folder an installer put this version in (installer/waymark.nsi), or undefined for every other release. */
const installedIn = ({ appRoot }: Pick<Start, 'appRoot'>): string | undefined => /^app-/.test(basename(appRoot)) && existsSync(join(dirname(appRoot), 'install.ini')) ? dirname(appRoot) : undefined;

/**
 * The name of the program on Windows (#247). An installation has the name of its icon. For all other releases it is one
 * that is not taken by an installation beside them.
 */
export function programName(start: Pick<Start, 'appRoot'>): string {
  const folder = installedIn(start);
  return (folder && /^Name=(.+?)\s*$/m.exec(readFileSync(join(folder, 'install.ini'), 'latin1'))?.[1]) || 'Waymark Browser';
}

const startMenu = (): string => join(app.getPath('appData'), PROGRAMS);
const iconAt = (file: string): Electron.ShortcutDetails | undefined => { try { return shell.readShortcutLink(file); } catch { return undefined; } }; // there is none, or a broken one
/** What an icon starts is there: the program, and the settings it names. */
const leads = ({ target, args }: Electron.ShortcutDetails): boolean => existsSync(target) && existsSync(settingsOfIcon(args ?? '') ?? target);

/**
 * The start menu has one icon for the Waymarks of this computer. A trial or a test, with settings of its own and in no
 * list of instances, has one with its port in the name: it must not take the one by which a person finds Waymark.
 */
function startMenuIcon(start: Start, port: number): string {
  const ours = installedIn(start) || isDefaultElectronConfig(start.configPath, start.appRoot) || instancePorts().includes(port);
  return join(startMenu(), `${programName(start)}${ours ? '' : ` ${port}`}.lnk`);
}

/** Whether the window of this Waymark stands under one taskbar icon with those of the others (windowsTaskbar.ts). */
export function standsWithOthers(start: Start, port: number): boolean {
  if (start.platform !== 'win32') return false;
  const folder = join(app.getPath('appData'), PINNED), icons = existsSync(folder) ? readdirSync(folder).filter(name => /\.lnk$/i.test(name)) : [];
  const pinned = icons.flatMap(name => { try { return shell.readShortcutLink(join(folder, name)).appUserModelId ?? []; } catch { return []; } });
  return oneTaskbarIcon({ ownId: windowsAppUserModelId(start), port, instances: instancePorts(), installed: Boolean(installedIn(start)), pinned });
}

/** What an icon has to hold to be this Waymark, to the taskbar and to Windows' notifications as well. */
function wanted(start: Start) {
  const appUserModelId = windowsAppUserModelId(start), hash = createHash('sha256').update(appUserModelId).digest('hex'), folder = installedIn(start);
  return {
    // Electron compares the folder with the one of its executable; Waymark itself does not depend on it (claim.ts).
    target: process.execPath, args: startArguments(start).map(quoteWindowsArg).join(' '), cwd: dirname(process.execPath), appUserModelId,
    toastActivatorClsid: `{${[hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-').toUpperCase()}}`,
    icon: join(folder ?? start.appRoot, folder ? 'waymark.ico' : 'dist/app/icon.ico'), iconIndex: 0
  };
}

function bring(file: string, icon: ReturnType<typeof wanted>, owns: (link: Electron.ShortcutDetails) => boolean, create = false): boolean {
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return create && shell.writeShortcutLink(file, 'create', icon);
    if (!info.isFile() || info.nlink !== 1) return false;
    const found = shell.readShortcutLink(file);
    if (!owns(found)) return false;
    const keys = ['target', 'args', 'cwd', 'appUserModelId', 'toastActivatorClsid'] as const;
    if (keys.every(key => found[key]?.toLowerCase() === icon[key].toLowerCase())) return false;
    return shell.writeShortcutLink(file, 'update', icon);
  } catch { return false; }
}

/**
 * Before a notification: Windows shows one only for a program with an icon in the start menu, so Electron makes that icon
 * when it is not there or not exactly as it wants it. Its own has no arguments and opens an empty Electron window. Ours
 * is there first, and one of Electron's from an earlier release is taken away.
 */
export function keepStartMenuIcon(start: Start, port: number): void {
  if (start.platform !== 'win32') return;
  const folder = installedIn(start), icon = wanted(start);
  bring(startMenuIcon(start, port), icon, folder ? link => belongsToInstallation(link, folder, start) : isManagedShortcut, true);
  const file = join(startMenu(), 'Electron.lnk'), stray = iconAt(file);
  if (stray && isEmptyElectronShortcut(stray, icon)) remove(file);
}

/**
 * A Waymark that shows no window by itself needs a place where a person finds it (#338): the icon in the start menu. The
 * Waymarks of a computer share it, and it opens the one whose window was `used` last; from there the list of instances
 * leads to the others. A mere start takes it only when it is missing or leads nowhere any more.
 */
export function shareStartMenuIcon(start: Start, port: number, used: boolean): void {
  if (start.platform !== 'win32') return;
  const folder = startMenu(), name = programName(start);
  // What a trial left there. One that is ended by force cannot take it away itself.
  for (const file of existsSync(folder) ? readdirSync(folder).filter(item => item.startsWith(`${name} `) && /^\d+\.lnk$/i.test(item.slice(name.length + 1))).map(item => join(folder, item)) : []) {
    const left = iconAt(file);
    if (left && isManagedShortcut(left) && !leads(left)) remove(file);
  }
  if (installedIn(start) || !instancePorts().includes(port)) return;
  const shared = iconAt(join(folder, `${name}.lnk`));
  if (!used && shared && leads(shared) && shared.appUserModelId !== windowsAppUserModelId(start)) return;
  keepStartMenuIcon(start, port);
}

/**
 * Every installed version has a folder of its own. The installer moves the icons on the desktop and in the start menu
 * along; one that a person pinned to the taskbar still names the folder of an earlier version. The version that runs
 * points all of them at itself and gives them the id of its window, which makes them one button on the taskbar.
 */
export function followShortcuts(start: Start): string[] {
  const folder = start.platform === 'win32' ? installedIn(start) : undefined;
  if (!folder) return [];
  const icon = wanted(start), places = [app.getPath('desktop'), join(app.getPath('appData'), PROGRAMS), join(app.getPath('appData'), PINNED)];
  const owns = (link: Electron.ShortcutDetails) => belongsToInstallation(link, folder, start);
  return places.filter(existsSync).flatMap(place => readdirSync(place).filter(name => /\.lnk$/i.test(name)).map(name => join(place, name)))
    .filter(file => bring(file, icon, owns));
}

/**
 * Takes away what an update left: the installer cannot remove the version before while the last of its process is going.
 * Only folders made before this one, because an installer may be putting the next version beside it right now.
 */
export async function removeEarlierVersions({ appRoot, platform }: Pick<Start, 'appRoot' | 'platform'>): Promise<void> {
  const folder = platform === 'win32' ? installedIn({ appRoot }) : undefined;
  if (!folder) return;
  const own = (await stat(appRoot)).birthtimeMs;
  for (const name of (await readdir(folder)).filter(item => /^(?:app|old)-/.test(item) && item !== basename(appRoot))) {
    const path = join(folder, name), gone = join(folder, name.replace(/^(?:old-)?/, 'old-'));
    try {
      if ((await stat(path)).birthtimeMs >= own) continue;
      if (path !== gone) await atomicRename(path, gone); // refused while anything runs from it, which then stays whole
      await rm(gone, { recursive: true, force: true });
    } catch { /* the next start tries again */ }
  }
}

function remove(file: string): void { try { unlinkSync(file); } catch { /* it is looked at again the next time */ } }
