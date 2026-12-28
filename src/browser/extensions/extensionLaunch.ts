import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import type { AppConfig } from '../../core/options.js';
import { loadUnpacked } from '../engine/cdpEcho.js';
import { ExtensionStore } from './ExtensionStore.js';

/**
 * Loading a profile's extensions into its own browser only (#120). Chromium, Edge and Chrome for Testing take
 * `--disable-extensions-except` and `--load-extension` with the store folders of the ids the profile lists. Google
 * Chrome 137 and later ignore those switches, but accept the same folders over DevTools once they run (measured on
 * 159, 2026-12-23): Waymark hands them over at every start, before the first page. What a browser refuses is reported
 * with what to use instead, rather than starting it as if the extensions were there.
 */
export type BrowserBrand = 'google-chrome' | 'chrome-for-testing' | 'chromium' | 'edge' | 'unknown';
export interface ExtensionDiagnostic { reason: 'branded-chrome' | 'engine' | 'missing' | 'path'; message: string; extensions: string[]; suggest?: string[] }
/** `afterStart`: folders to hand over once the browser runs; they count as `loaded` when it took them. */
export interface ExtensionLaunch { args: string[]; loaded: string[]; afterStart?: string[]; diagnostic?: ExtensionDiagnostic }

/** Google Chrome stopped honouring --load-extension in this major version. */
export const CHROME_WITHOUT_LOAD_EXTENSION = 137;
const brands = new Map<string, Promise<{ brand: BrowserBrand; major?: number }>>();

/** Which browser an executable is, and its major version: from `--version`, or on Windows from its path and folders. */
export function browserBrand(exe: string): Promise<{ brand: BrowserBrand; major?: number }> {
  let known = brands.get(exe);
  if (!known) brands.set(exe, known = (async () => {
    let text = exe;
    if (process.platform !== 'win32') {
      try { text = (await promisify(execFile)(exe, ['--version'], { timeout: 5000 })).stdout; } catch { /* the path alone */ }
    } else {
      try { text += ' ' + readdirSync(dirname(exe)).filter(name => /^\d+\.\d+\.\d+\.\d+$/.test(name)).sort().at(-1); } catch { /* the path alone */ }
    }
    const major = Number(/(\d+)\.\d+\.\d+/.exec(text)?.[1]) || undefined;
    const brand: BrowserBrand = /for testing|chrome-(win|mac|linux)/i.test(text) ? 'chrome-for-testing' : /edge/i.test(text) ? 'edge'
      : /google[\\/ ]chrome/i.test(text) ? 'google-chrome' : /chromium/i.test(text) ? 'chromium' : 'unknown';
    return { brand, ...(major ? { major } : {}) };
  })());
  return known;
}

export const assignedExtensions = (config: Pick<AppConfig, 'profiles'>, profile: string): string[] => config.profiles?.[profile]?.extensions ?? [];

export const SUGGEST = ['Microsoft Edge (engine edge)', 'Chromium (engine chromium)', 'Chrome for Testing (WAYMARK_CHROME)'];
const refused = (profile: string, ids: string[], why: string): ExtensionDiagnostic => ({
  reason: 'branded-chrome', extensions: ids, suggest: SUGGEST,
  message: `Google Chrome did not take ${ids.length === 1 ? 'an extension' : 'extensions'} of profile ${profile} (${why}), so it opened without. Give it another browser: waymark profiles --configure ${profile} --engine edge, or chromium, or Chrome for Testing through WAYMARK_CHROME.`
});

/** The flags for this profile's browser, or why its extensions cannot be loaded there. */
export async function extensionLaunch(config: AppConfig, profile: string, exe: string): Promise<ExtensionLaunch> {
  const ids = assignedExtensions(config, profile);
  if (!ids.length) return { args: [], loaded: [] };
  const { brand, major } = await browserBrand(exe);
  const afterStart = brand === 'google-chrome' && (major ?? CHROME_WITHOUT_LOAD_EXTENSION) >= CHROME_WITHOUT_LOAD_EXTENSION;
  const store = new ExtensionStore(config);
  const present = ids.filter(id => existsSync(store.dirOf(id)));
  const dirs = present.map(id => store.dirOf(id));
  if (dirs.some(dir => dir.includes(','))) return { args: [], loaded: [], diagnostic: { reason: 'path', extensions: ids, message: `The extension folder ${store.root} has a comma in its path, which the browser's command line cannot carry. Move Waymark's data folder.` } };
  const missing = ids.filter(id => !present.includes(id));
  return {
    ...(afterStart && dirs.length ? { afterStart: dirs } : {}),
    args: dirs.length && !afterStart ? [`--disable-extensions-except=${dirs.join(',')}`, `--load-extension=${dirs.join(',')}`] : [],
    loaded: afterStart ? [] : present,
    ...(missing.length ? { diagnostic: { reason: 'missing', extensions: missing, message: `Profile ${profile} lists extensions that are not installed: ${missing.join(', ')}. Install them (waymark profiles --install-extension FILE) or take them off the profile.` } } : {})
  };
}

/** Hand over what the command line could not carry, and say what the browser refused. */
export async function finishExtensionLaunch(profile: string, launch: ExtensionLaunch, port: number): Promise<ExtensionLaunch> {
  if (!launch.afterStart?.length) return launch;
  const results = await loadUnpacked(port, launch.afterStart);
  const failed = results.filter(item => item.error);
  return {
    args: launch.args, loaded: results.flatMap(item => item.id ?? []),
    ...(failed.length ? { diagnostic: refused(profile, failed.map(item => basename(item.dir)), failed[0].error!) } : launch.diagnostic ? { diagnostic: launch.diagnostic } : {})
  };
}

const launches = new WeakMap<object, Map<string, ExtensionLaunch & { at: string }>>();
/** What the last start of each profile's browser loaded, and why not, for the extensions listing. */
export function noteExtensionLaunch(config: object, profile: string, launch: ExtensionLaunch): void {
  const known = launches.get(config) ?? new Map();
  launches.set(config, known);
  if (launch.loaded.length || launch.diagnostic) known.set(profile, { ...launch, at: new Date().toISOString() });
  else known.delete(profile);
}
export const lastExtensionLaunch = (config: object, profile: string) => launches.get(config)?.get(profile);
