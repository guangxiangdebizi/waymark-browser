import { win32 } from 'node:path';
import { parseWaymarkLaunchFlags, shortcutArguments, startArguments, windowsAppUserModelId, type WindowsTaskbarOptions } from './windowsTaskbar.js';

type Link = Pick<Electron.ShortcutDetails, 'target' | 'args' | 'appUserModelId' | 'description'>;
type Start = Omit<WindowsTaskbarOptions, 'inProcess' | 'execPath'>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sameLaunch = (args: string[], expected: string[]) => args.length === expected.length && expected.every((arg, i) => same(args[i], arg));

/**
 * A Shell item (including File Explorer) can have no filesystem path. Never resolve a link against
 * process.cwd(): it is usually the version being installed. The old version need not still exist.
 * Our generated links have no description. Preserve custom links and Shell descriptions left by older updates.
 */
function launchRoot({ target, description }: Link): string | undefined {
  if (description || !win32.isAbsolute(target) || win32.parse(target).root.length <= 1) return;
  return /^(.+)\\node_modules\\electron\\dist\\electron\.exe$/i.exec(win32.normalize(target))?.[1];
}

/** NSIS links have no ID until first launch. Both their entry script and their data must belong to this install. */
export function belongsToInstallation(link: Link, folder: string, start: Start): boolean {
  const root = launchRoot(link);
  if (!root || !/^app-.+/i.test(win32.basename(root)) || !same(win32.dirname(root), folder)) return false;
  if (link.appUserModelId && link.appUserModelId !== windowsAppUserModelId(start)) return false;
  return sameLaunch(shortcutArguments(link.args ?? ''), startArguments({ ...start, appRoot: root }));
}

/** Shared Start menu links can point at another managed release. Their filename alone proves nothing. */
export function isManagedShortcut(link: Link): boolean {
  const root = launchRoot(link);
  if (!root || !link.appUserModelId) return false;
  const args = shortcutArguments(link.args ?? ''), flags = parseWaymarkLaunchFlags(args, {});
  if (!flags.inProcess || flags.dataFolder) return false; // The installer has its own links.
  const start = { platform: 'win32' as const, appRoot: root, ...flags };
  return link.appUserModelId === windowsAppUserModelId(start) && sameLaunch(args, startArguments(start));
}

export function isEmptyElectronShortcut(link: Link, own: { target: string; appUserModelId: string }): boolean {
  return Boolean(!link.args && link.appUserModelId === own.appUserModelId && launchRoot(link) && same(link.target, own.target));
}
