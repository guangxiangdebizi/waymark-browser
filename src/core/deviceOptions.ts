import { phoneLayout, type PhoneLayout, type LayoutOptions } from './phoneLayout.js';
import { GPU_FAMILY_KEYS, findGpus, type GpuMatch } from './gpuFamilies.js';
import { isChromeDeviceMemoryBucket } from './personaSpec.js';

/**
 * `profiles.<name>.device`: the device a Persona presents, chosen instead of drawn, and when it changes (#144). Every
 * value may be one or a list to draw from, so an experiment can hold one factor and vary another. What is left out is
 * drawn to agree with this machine.
 */
export interface DeviceOptions extends LayoutOptions {
  /**
   * `auto`: this computer's own card, or the one the account was given before #213. `host`: its own in any case.
   * `random`: another card of the same architecture, drawn once. Or a card ("RTX 5070", "0x2F04"), an architecture ("blackwell"), a list of cards.
   */
  gpu?: string | string[];
  /** `auto`, or CSS size and DPR: "1920x1080", "1536x864@1.25". */
  screen?: string | string[];
  /** `auto`, or logical cores. */
  cores?: number | number[] | 'auto';
  /** `host` (as Chrome reports this machine), or navigator.deviceMemory in GB. */
  memory?: number | number[] | 'host';
  /** When a new device is drawn: `never`, `exit` (the profile leaves through another address), `start`, or an interval such as "6h". */
  change?: string;
  /** The same seed, profile name and settings give the same devices in the same order. */
  seed?: string;
  /** Keep cookies and site storage when the device changes; without it a new device starts empty. */
  keepSiteData?: boolean;
  /** Experiments: present what is set even where surfaces contradict one another. */
  unchecked?: boolean;
  /** `engine` (default) or `script`, the way it was done before #144: the ablation arm. */
  apply?: 'engine' | 'script';
}

export interface ScreenChoice { width: number; height: number; dpr: number }
export type DeviceChange = { on: 'never' | 'exit' | 'start' } | { on: 'interval'; everyMs: number };
export interface DeviceSettings {
  layout?: PhoneLayout;
  gpu?: 'host' | 'random' | GpuMatch[];
  screens?: ScreenChoice[];
  cores?: number[];
  memory?: number[];
  change: DeviceChange;
  seed?: string;
  keepSiteData: boolean;
  unchecked: boolean;
  apply: 'engine' | 'script';
}

const KEYS = ['form', 'model', 'orientation', 'input', 'keyboard', 'gpu', 'screen', 'cores', 'memory', 'change', 'seed', 'keepSiteData', 'unchecked', 'apply'] as const satisfies ReadonlyArray<keyof DeviceOptions>;
const LISTED = new Set<string>(['model', 'gpu', 'screen', 'cores', 'memory']);
const UNITS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const asList = <T>(value: T | T[]): T[] => Array.isArray(value) ? value : [value];

type Refuse = (field: string, message: string) => Error;

function screenOf(value: unknown, refuse: Refuse): ScreenChoice {
  const match = typeof value === 'string' ? /^(\d{3,5})x(\d{3,5})(?:@(\d(?:\.\d{1,3})?))?$/i.exec(value.trim()) : null;
  const screen = match && { width: Number(match[1]), height: Number(match[2]), dpr: match[3] ? Number(match[3]) : 1 };
  if (!screen || screen.width < 640 || screen.height < 480 || screen.dpr < 0.5 || screen.dpr > 4) throw refuse('screen', 'expected "auto" or a CSS size with its DPR such as "1920x1080" or "1536x864@1.25"');
  return screen;
}

function changeOf(value: unknown, refuse: Refuse): DeviceChange {
  if (value === undefined || value === 'never') return { on: 'never' };
  if (value === 'exit' || value === 'start') return { on: value };
  const match = typeof value === 'string' ? /^(\d{1,4})\s*([mhd])$/.exec(value.trim()) : null;
  if (!match || !Number(match[1])) throw refuse('change', 'expected never, exit, start or an interval such as "30m", "6h" or "2d"');
  return { on: 'interval', everyMs: Number(match[1]) * UNITS[match[2]] };
}

function gpusOf(value: unknown, refuse: Refuse): DeviceSettings['gpu'] {
  if (value === undefined || value === 'auto') return undefined;
  if (value === 'host' || value === 'random') return value;
  const names = asList(value);
  if (!names.length || names.some(name => typeof name !== 'string' || !name.trim())) throw refuse('gpu', 'expected auto, host, random, a card such as "RTX 5070", or a list of cards');
  return names.flatMap(name => {
    const found = findGpus(name as string);
    if (!found.length) throw refuse('gpu', `${JSON.stringify(name)} is not a card Waymark knows; write one such as "RTX 5070" or "UHD Graphics 630", its device id ("0x2F04"), or an architecture (${GPU_FAMILY_KEYS.join(', ')})`);
    return found;
  });
}

function numbersOf(value: unknown, field: string, auto: string, valid: (n: number) => boolean, hint: string, refuse: Refuse): number[] | undefined {
  if (value === undefined || value === auto) return undefined;
  const list = asList(value);
  if (!list.length || list.some(n => typeof n !== 'number' || !valid(n))) throw refuse(field, `expected ${auto}, ${hint}`);
  return list as number[];
}

/** The checked form of `device`. `signedIn`: a profile whose accounts know its device, which never changes by itself. */
export function deviceSettings(value: unknown, signedIn: boolean, refuse: Refuse, profile = ''): DeviceSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refuse('', 'expected an object such as {"gpu": "RTX 5070", "screen": "1920x1080", "cores": 16}');
  const options = value as Record<string, unknown>;
  const unknown = Object.keys(options).find(key => !(KEYS as readonly string[]).includes(key));
  if (unknown) throw refuse(unknown, `is not a device setting; there are ${KEYS.join(', ')}`);
  for (const key of ['keepSiteData', 'unchecked']) if (options[key] !== undefined && typeof options[key] !== 'boolean') throw refuse(key, 'expected true or false');
  if (options.seed !== undefined && (typeof options.seed !== 'string' || !options.seed.trim() || options.seed.length > 64)) throw refuse('seed', 'expected 1 to 64 characters');
  if (options.apply !== undefined && options.apply !== 'engine' && options.apply !== 'script') throw refuse('apply', 'expected engine or script');
  const layout = phoneLayout(options, signedIn, refuse, profile);
  const change = changeOf(options.change, refuse);
  if (change.on !== 'never' && signedIn) throw refuse('change', 'is only allowed for anonymous profiles (cookies.anonymous: true); Waymark never changes the device of a signed-in account');
  const gpu = gpusOf(options.gpu, refuse);
  const screens = options.screen === undefined || options.screen === 'auto' ? undefined : asList(options.screen).map(item => screenOf(item, refuse));
  if (screens && !screens.length) throw refuse('screen', 'expected at least one size');
  const cores = numbersOf(options.cores, 'cores', 'auto', n => Number.isInteger(n) && n >= 2 && n <= 128, 'a number of logical cores from 2 to 128, or a list', refuse);
  const memory = numbersOf(options.memory, 'memory', 'host', isChromeDeviceMemoryBucket, 'a value Chrome reports (2, 4, 8, 16 or 32), or a list', refuse);
  return {
    ...(layout ? { layout } : {}),
    ...(gpu ? { gpu } : {}), ...(screens ? { screens } : {}), ...(cores ? { cores } : {}), ...(memory ? { memory } : {}), change,
    ...(options.seed ? { seed: (options.seed as string).trim() } : {}),
    keepSiteData: options.keepSiteData === true, unchecked: options.unchecked === true, apply: options.apply === 'script' ? 'script' : 'engine'
  };
}

/** What it costs to show another card than this computer's (#213); undefined where none is asked for. */
export function cardCost(device: DeviceOptions | undefined): string | undefined {
  const { gpu = 'auto' } = device ?? {};
  return gpu === 'auto' || gpu === 'host' ? undefined
    : 'device.gpu gives this profile another graphics card than this computer has. A script answers for it in every page, and a site that checks its functions can tell that the name was changed. Without gpu the profile shows the computer\'s own card, and nothing is changed in the page.';
}

/** `gpu=RTX 5070,RTX 5080; cores=8,16; change=6h` as the command line writes it; JSON is taken as it is. */
export function parseDeviceText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) { try { return JSON.parse(trimmed); } catch { return undefined; } }
  const out: Record<string, unknown> = {};
  for (const part of trimmed.split(';').map(item => item.trim()).filter(Boolean)) {
    const at = part.indexOf('=');
    if (at < 1) return undefined;
    const key = part.slice(0, at).trim(), values = part.slice(at + 1).split(',').map(item => item.trim()).filter(Boolean);
    const typed = values.map(item => key === 'seed' ? item : item === 'true' ? true : item === 'false' ? false : /^\d+(\.\d+)?$/.test(item) ? Number(item) : item);
    out[key] = LISTED.has(key) && typed.length > 1 ? typed : typed[0];
  }
  return out;
}
