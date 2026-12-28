import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DeviceSettings } from '../../core/deviceOptions.js';
import { removeTree } from '../../core/files.js';
import { angleStrings, gpuChoices, type GpuFamily } from '../../core/gpuFamilies.js';
import { hardwareSignature } from '../../core/personaSpec.js';
import { WaymarkError } from '../../errors.js';
import type { HostGpu } from './deviceTemplates.js';
import { hashSeed, type DevicePersona } from './PersonaCatalog.js';
import { phonePersona } from './phonePersona.js';

/** One of `list`, the same one for as long as the persona is the same device. */
function choose<T>(list: readonly T[], persona: DevicePersona, factor: string): T {
  return list[hashSeed(`${persona.seed}|${factor}`) % list.length];
}

const familyName = (family: GpuFamily | undefined) => family ? `${family.vendor}/${family.architecture}` : undefined;

function wrongCard(persona: DevicePersona, host: HostGpu | undefined): WaymarkError {
  const own = familyName(host?.family), cards = [...new Set((gpuChoices(host?.family)?.devices ?? []).map(item => item.name))];
  return new WaymarkError('USAGE', host
    ? `Profile ${persona.profile}: none of the cards in device.gpu has this machine's architecture (${own ?? host.renderer}), which WebGPU tells every page.${cards.length ? ` Cards that agree: ${cards.join(', ')}.` : ''} For an experiment that needs the contradiction set device.unchecked: true.`
    : `Profile ${persona.profile}: the browser did not say which card this machine has, so device.gpu cannot be checked. Try again, or set device.unchecked: true.`,
  { profile: persona.profile, setting: 'device.gpu', ...(own ? { architecture: own } : {}), cards });
}

function withCard(persona: DevicePersona, device: DeviceSettings, host: HostGpu | undefined): DevicePersona {
  // `random` was drawn when the engine told its card (settlePersonaDevice), and is stored.
  if (!device.gpu || device.gpu === 'random') return persona;
  if (device.gpu === 'host') {
    return { ...persona, gpu: { basis: 'host', ...host?.family }, webgl: { ...persona.webgl, unmaskedVendor: host?.vendor ?? '', unmaskedRenderer: host?.renderer ?? '' } };
  }
  const own = familyName(host?.family);
  const fitting = device.unchecked ? device.gpu : device.gpu.filter(item => own && familyName(item.family) === own);
  if (!fitting.length) throw wrongCard(persona, host);
  const { family, device: card } = choose(fitting, persona, 'gpu');
  return { ...persona, gpu: { basis: 'set', ...family }, webgl: { ...persona.webgl, ...angleStrings(family.vendor, card) } };
}

/** The part of `device` that needs no browser: its screen decides the window the browser starts with. */
export function withDeviceShape(persona: DevicePersona, device: DeviceSettings | undefined): DevicePersona {
  if (!device) return persona;
  if (device.layout) {
    const phone = phonePersona(persona, device.layout);
    return { ...phone, hardwareSignature: hardwareSignature(phone) };
  }
  const screen = device.screens && choose(device.screens, persona, 'screen');
  const next: DevicePersona = {
    ...persona,
    ...(device.cores ? { hardwareConcurrency: choose(device.cores, persona, 'cores') } : {}),
    ...(device.memory ? { deviceMemory: choose(device.memory, persona, 'memory'), memoryIsSet: true } : {}),
    ...(screen ? { screen: { ...persona.screen, ...screen, availWidth: screen.width, availHeight: screen.height } } : {}),
    ...(device.apply === 'script' ? { byScript: true } : {})
  };
  return { ...next, hardwareSignature: hardwareSignature(next) };
}

/** The persona as `device` wants it presented. The stored one stays as drawn, so removing the setting brings it back. */
export function withDeviceSettings(persona: DevicePersona, device: DeviceSettings | undefined, host: HostGpu | undefined): DevicePersona {
  if (!device) return persona;
  const next = withCard(withDeviceShape(persona, device), device, host);
  return { ...next, hardwareSignature: hardwareSignature(next) };
}

/** Why a new device is due before a start, or undefined. `route` names how the profile leaves now. */
export function deviceDue(persona: DevicePersona, device: DeviceSettings | undefined, route: string | undefined, now = Date.now()): 'start' | 'exit' | 'interval' | undefined {
  const change = device?.change;
  if (!change || change.on === 'never' || !persona.presentedAt) return undefined;
  if (change.on === 'start') return 'start';
  if (change.on === 'interval') return now - Date.parse(persona.createdAt) >= change.everyMs ? 'interval' : undefined;
  return route && persona.exit?.route && persona.exit.route !== route ? 'exit' : undefined;
}

/** A name for how a profile leaves, with nothing in it that signs in anywhere. */
export function routeName(server: { scheme: string; host: string; port: number; username?: string }): string {
  // Many providers put the exit's session into the user name.
  const user = server.username ? `#${createHash('sha256').update(server.username).digest('hex').slice(0, 8)}` : '';
  return `${server.scheme}://${server.host}:${server.port}${user}`;
}

// Chromium can use SQLite files instead of the older, space-separated Web Storage folders.
const STORAGE_FILES = ['LocalStorage', 'SessionStorage'].flatMap(name => [name, name + '-wal', name + '-shm', name + '-journal']);
const SITE_DATA = [...STORAGE_FILES, 'Network', 'Cookies', 'Cookies-journal', 'Local Storage', 'Session Storage', 'IndexedDB', 'Service Worker', 'File System', 'WebStorage', 'Storage', 'blob_storage', 'Cache', 'Code Cache', 'Login Data', 'Login Data-journal', 'History', 'History-journal', 'Sessions'];

/** What sites stored in an anonymous profile's browser, which would tie the new device to the old one. The browser must be closed. */
export async function clearSiteData(engineDir: string): Promise<void> {
  await removeTree(SITE_DATA.map(name => join(engineDir, 'Default', name)), { maxRetries: 5, retryDelay: 200 });
}
