import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { fromRoot } from '../../core/paths.js';
import type { AppConfig } from '../../types.js';
import type { AtStart } from '../persona/identityLaunch.js';
import type { DevicePersona } from '../persona/PersonaCatalog.js';
import { ZONE_TABLE, zoneTable } from '../persona/zoneTable.js';
import { askStartPage } from './cdpEcho.js';

/**
 * What a browser is told before it runs (#513). A value that DevTools lays over a tab is missing wherever no session is yet
 * or any more; one the browser was started with is in every process it makes. Whether it took it is asked afterwards,
 * so a Chrome that one day no longer listens gets the overrides back by itself.
 */
export interface Birth { args: string[]; env: Record<string, string> }

/**
 * What a page is told of the device that points. A computer that nobody sits at (a server, a remote session without its
 * viewer) has none, and `pointer: none` told that to every site. Values of Blink's own settings, which it
 * applies after those of the system (WebViewImpl::UpdateWebPreferences); 4 is fine and 2 coarse, hover 2 and none 1.
 */
const settings = (points: number, pointer: number, hover: number) => `--blink-settings=maxTouchPoints=${points},primaryPointerType=${pointer},availablePointerTypes=${pointer},primaryHoverType=${hover},availableHoverTypes=${hover}`;
const POINTERS = { mouse: ['--touch-events=disabled', settings(0, 4, 2)], touch: ['--touch-events=enabled', settings(5, 2, 1)] } as const;

export function birthOf(config: AppConfig, { locale, zone, screen, pointer }: AtStart, platform: NodeJS.Platform = process.platform): Birth {
  return {
    args: [...(locale ? [`--lang=${locale}`] : []), ...(screen ? [`--screen-info=${screen}`] : []), ...(pointer ? POINTERS[pointer] : [])],
    // On Linux Chrome looks for its language in the environment alone (GetCandidates in l10n_util.cc).
    env: { ...(locale && platform === 'linux' ? { LANGUAGE: locale.replace('-', '_') } : {}), ...(zone ? zoneEnvironment(config, zone, platform) : {}) }
  };
}

/** ICU reads TZ everywhere but on Windows, where it asks the system and has a table for the answer. */
function zoneEnvironment(config: AppConfig, zone: string, platform: NodeJS.Platform): Record<string, string> {
  if (platform !== 'win32') return { TZ: zone };
  const folder = join(config.settingsFile ? dirname(resolve(config.settingsFile)) : fromRoot(config.browser.userDataDir), 'zones', zone.replace(/[^\w+-]+/g, '_')), file = join(folder, ZONE_TABLE), table = zoneTable(zone);
  try {
    if (!existsSync(file) || !readFileSync(file).equals(table)) atomicWriteFileSync(file, table);
    return { ICU_TIMEZONE_FILES_DIR: folder };
  } catch { return {}; }
}

/** A renderer process begins with the computer's zone and has the browser's some milliseconds later. */
const LOOKS = 10, BETWEEN_LOOKS_MS = 50;

/** What it was `told` that the browser says by itself, on its start page and before anything is laid over it. */
export async function saidByBrowser(port: number, persona: DevicePersona, told: AtStart): Promise<DevicePersona['saysItself']> {
  const { geo: { timezone, locale }, screen: { width, height, dpr } } = persona;
  const look = `(() => { const own = Intl.DateTimeFormat().resolvedOptions(); let zone; try { zone = Intl.DateTimeFormat('en', { timeZone: ${JSON.stringify(timezone)} }).resolvedOptions().timeZone; } catch {} return { zone: own.timeZone === zone, locale: own.locale === ${JSON.stringify(locale)}, screen: [screen.width, screen.height, screen.availWidth, screen.availHeight, devicePixelRatio].join() === '${[width, height, width, height, dpr].join()}' }; })()`;
  let said: Record<string, boolean> = {};
  for (let n = 0; n < LOOKS && !said.zone && (!n || told.zone); n++) {
    if (n) await new Promise(done => setTimeout(done, BETWEEN_LOOKS_MS));
    said = await askStartPage<Record<string, boolean>>(port, look).catch(() => undefined) ?? {};
  }
  return (['zone', 'locale', 'screen'] as const).filter(name => told[name] && said[name]);
}
