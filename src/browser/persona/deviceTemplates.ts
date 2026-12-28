import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { angleStrings, gpuChoices, type GpuFamily } from '../../core/gpuFamilies.js';
import { hardwareSignature, isWindows11Host, personaOsToFamily, type HardwareSignatureInput, type HostOsFamily, type PersonaArch, type PersonaOsName, type PersonaPlatform } from '../../core/personaSpec.js';

/** The graphics card the engine renders with (engineHostGpu, Electron's getGPUInfo): what a persona's card must agree with. */
export interface HostGpu {
  /** WebGL's unmasked vendor and renderer on this machine, as pages read them. */
  vendor: string;
  renderer: string;
  /** Its WebGPU architecture, when known (src/core/gpuFamilies.ts). */
  family?: GpuFamily;
}

/**
 * Where a persona's card comes from (issue #144). `family`: another card of the computer's architecture, so WebGPU agrees:
 * `device.gpu: "random"`, and what personas were given before #213. `host`: the computer's own, because there was no other
 * to give; one is drawn where there is. With `own` it is meant to be the computer's, whichever that is, as in every persona
 * made since #213. `unsettled`: made before any engine told its card; the first launch settles it. `set`: chosen in the
 * profile's `device` settings. Personas older than #144 carry no `gpu` and keep their card.
 */
export interface PersonaGpu {
  basis: 'family' | 'host' | 'set' | 'unsettled'; vendor?: string; architecture?: string; own?: true;
  /** While unsettled: the cores of the device before this one, where nothing else a site could compare is different. */
  notCores?: number;
}

interface ScreenSpec {
  width: number;
  height: number;
  taskBar: number;
  dpr: number;
  hdr: boolean;
  colorGamut: 'srgb' | 'p3';
}

export interface DeviceTemplate {
  id: string;
  os: PersonaOsName;
  windowsVersion?: 10 | 11;
  platform: PersonaPlatform;
  platformVersion: string;
  architecture: PersonaArch;
  uaOsToken: string;
  hardwareConcurrency: number[];
  deviceMemory: number[];
  screens: ScreenSpec[];
  webgl: {
    vendor: string;
    renderer: string;
    unmaskedVendor: string;
    unmaskedRenderer: string;
    maxTextureSize: number;
    maxViewportDims: [number, number];
  };
  fonts: string[];
  sampleRate: number;
}

/**
 * Windows screens as pages read them: CSS size x DPR is a panel that exists (1536x864 at 1.25 is a 1920x1080 one). All of
 * them hold the browser window (fitWindowToScreen).
 */
const WIN_SCREENS: ScreenSpec[] = ([
  [1920, 1080, 1], [1536, 864, 1.25], [2560, 1440, 1], [2048, 1152, 1.25], [1707, 960, 1.5], [2560, 1440, 1.5], [1920, 1200, 1], [1536, 960, 1.25]
] as const).map(([width, height, dpr]) => ({ width, height, taskBar: 48, dpr, hdr: false, colorGamut: 'srgb' }));

const WIN_BASE_FONTS = ['Arial', 'Calibri', 'Cambria', 'Consolas', 'Courier New', 'Georgia', 'Microsoft YaHei', 'Segoe UI', 'SimSun', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana'];
const MAC_BASE_FONTS = ['Arial', 'Avenir', 'Courier New', 'Georgia', 'Helvetica', 'Helvetica Neue', 'Menlo', 'Monaco', 'PingFang SC', 'SF Pro Text', 'Times New Roman', 'Verdana'];
const LINUX_BASE_FONTS = ['Cantarell', 'DejaVu Sans', 'DejaVu Sans Mono', 'DejaVu Serif', 'Liberation Mono', 'Liberation Sans', 'Liberation Serif', 'Noto Sans', 'Noto Sans CJK SC', 'Ubuntu'];

const REAL_DEVICE_TEMPLATES: DeviceTemplate[] = [
  {
    id: 'win11-intel-xe', os: 'Windows', windowsVersion: 11, platform: 'Win32', platformVersion: '15.0.0', architecture: 'x86',
    uaOsToken: 'Windows NT 10.0; Win64; x64', hardwareConcurrency: [8, 12, 16], deviceMemory: [4, 8],
    screens: WIN_SCREENS,
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Intel)', unmaskedRenderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x0000A7A0) Direct3D11 vs_5_0 ps_5_0, D3D11)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...WIN_BASE_FONTS, 'Segoe UI Variable', 'Cascadia Mono'], sampleRate: 48000
  },
  {
    id: 'win11-nvidia-rtx', os: 'Windows', windowsVersion: 11, platform: 'Win32', platformVersion: '15.0.0', architecture: 'x86',
    uaOsToken: 'Windows NT 10.0; Win64; x64', hardwareConcurrency: [12, 16, 24], deviceMemory: [8],
    screens: WIN_SCREENS,
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (NVIDIA)', unmaskedRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU (0x000028E0) Direct3D11 vs_5_0 ps_5_0, D3D11)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...WIN_BASE_FONTS, 'Segoe UI Variable', 'Bahnschrift'], sampleRate: 48000
  },
  {
    id: 'win11-amd-radeon', os: 'Windows', windowsVersion: 11, platform: 'Win32', platformVersion: '15.0.0', architecture: 'x86',
    uaOsToken: 'Windows NT 10.0; Win64; x64', hardwareConcurrency: [8, 12, 16], deviceMemory: [4, 8],
    screens: WIN_SCREENS,
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (AMD)', unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...WIN_BASE_FONTS, 'Segoe UI Variable'], sampleRate: 48000
  },
  {
    id: 'win11-intel-uhd', os: 'Windows', windowsVersion: 11, platform: 'Win32', platformVersion: '15.0.0', architecture: 'x86',
    uaOsToken: 'Windows NT 10.0; Win64; x64', hardwareConcurrency: [4, 8, 12], deviceMemory: [2, 4, 8],
    screens: WIN_SCREENS,
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Intel)', unmaskedRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 (0x00004680) Direct3D11 vs_5_0 ps_5_0, D3D11)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...WIN_BASE_FONTS, 'Segoe UI Variable'], sampleRate: 48000
  },
  {
    id: 'win10-intel-uhd', os: 'Windows', windowsVersion: 10, platform: 'Win32', platformVersion: '10.0.0', architecture: 'x86',
    uaOsToken: 'Windows NT 10.0; Win64; x64', hardwareConcurrency: [4, 8], deviceMemory: [4, 8],
    screens: [
      { width: 1920, height: 1080, taskBar: 40, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 1600, height: 900, taskBar: 40, dpr: 1, hdr: false, colorGamut: 'srgb' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Intel)', unmaskedRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...WIN_BASE_FONTS, 'Arial Narrow'], sampleRate: 44100
  },
  {
    id: 'macos-apple-m1', os: 'macOS', platform: 'MacIntel', platformVersion: '14.5.0', architecture: 'arm',
    uaOsToken: 'Macintosh; Intel Mac OS X 10_15_7', hardwareConcurrency: [8], deviceMemory: [4, 8],
    screens: [
      { width: 1440, height: 900, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' },
      { width: 1680, height: 1050, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Apple)', unmaskedRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...MAC_BASE_FONTS, 'Hiragino Sans GB'], sampleRate: 48000
  },
  {
    id: 'macos-apple-m2', os: 'macOS', platform: 'MacIntel', platformVersion: '14.6.1', architecture: 'arm',
    uaOsToken: 'Macintosh; Intel Mac OS X 10_15_7', hardwareConcurrency: [8, 10], deviceMemory: [8],
    screens: [
      { width: 1440, height: 900, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' },
      { width: 1512, height: 982, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' },
      { width: 1680, height: 1050, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Apple)', unmaskedRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...MAC_BASE_FONTS, 'Hiragino Sans GB'], sampleRate: 48000
  },
  {
    id: 'macos-apple-m3', os: 'macOS', platform: 'MacIntel', platformVersion: '15.1.0', architecture: 'arm',
    uaOsToken: 'Macintosh; Intel Mac OS X 10_15_7', hardwareConcurrency: [8, 11, 12, 14], deviceMemory: [8],
    screens: [
      { width: 1728, height: 1117, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' },
      { width: 1680, height: 1050, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' },
      { width: 1512, height: 982, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Apple)', unmaskedRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...MAC_BASE_FONTS, 'Hiragino Sans GB', 'STHeiti'], sampleRate: 48000
  },
  {
    id: 'macos-apple-m4', os: 'macOS', platform: 'MacIntel', platformVersion: '15.2.0', architecture: 'arm',
    uaOsToken: 'Macintosh; Intel Mac OS X 10_15_7', hardwareConcurrency: [10, 12, 14], deviceMemory: [8],
    screens: [
      { width: 1512, height: 982, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' },
      { width: 1728, height: 1117, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' },
      { width: 2056, height: 1329, taskBar: 62, dpr: 2, hdr: true, colorGamut: 'p3' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Apple)', unmaskedRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...MAC_BASE_FONTS, 'Hiragino Sans GB', 'STHeiti'], sampleRate: 48000
  },
  {
    id: 'linux-intel-mesa', os: 'Linux', platform: 'Linux x86_64', platformVersion: '', architecture: 'x86',
    uaOsToken: 'X11; Linux x86_64', hardwareConcurrency: [4, 8, 12], deviceMemory: [4, 8],
    screens: [
      { width: 1920, height: 1080, taskBar: 32, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 2560, height: 1440, taskBar: 32, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 1536, height: 864, taskBar: 32, dpr: 1.25, hdr: false, colorGamut: 'srgb' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Intel)', unmaskedRenderer: 'ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics (ADL GT2), OpenGL 4.6)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...LINUX_BASE_FONTS, 'Fira Sans'], sampleRate: 48000
  },
  {
    id: 'linux-amd-radv', os: 'Linux', platform: 'Linux x86_64', platformVersion: '', architecture: 'x86',
    uaOsToken: 'X11; Linux x86_64', hardwareConcurrency: [8, 12, 16], deviceMemory: [4, 8],
    screens: [
      { width: 1920, height: 1080, taskBar: 32, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 2560, height: 1440, taskBar: 32, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 2048, height: 1152, taskBar: 32, dpr: 1.25, hdr: false, colorGamut: 'srgb' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (AMD)', unmaskedRenderer: 'ANGLE (AMD, AMD Radeon Graphics (radeonsi, rembrandt, LLVM 17.0.6, DRM 3.57), OpenGL 4.6)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...LINUX_BASE_FONTS, 'Inter'], sampleRate: 48000
  },
  {
    id: 'linux-nvidia-gl', os: 'Linux', platform: 'Linux x86_64', platformVersion: '', architecture: 'x86',
    uaOsToken: 'X11; Linux x86_64', hardwareConcurrency: [8, 12, 16, 24], deviceMemory: [8],
    screens: [
      { width: 1920, height: 1080, taskBar: 32, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 2560, height: 1440, taskBar: 32, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 2560, height: 1440, taskBar: 32, dpr: 1.5, hdr: false, colorGamut: 'srgb' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (NVIDIA Corporation)', unmaskedRenderer: 'ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4060/PCIe/SSE2, OpenGL 4.6.0)', maxTextureSize: 32768, maxViewportDims: [32768, 32768] },
    fonts: [...LINUX_BASE_FONTS, 'Roboto'], sampleRate: 48000
  },
  {
    id: 'linux-intel-uhd', os: 'Linux', platform: 'Linux x86_64', platformVersion: '', architecture: 'x86',
    uaOsToken: 'X11; Linux x86_64', hardwareConcurrency: [4, 8], deviceMemory: [2, 4, 8],
    screens: [
      { width: 1920, height: 1080, taskBar: 28, dpr: 1, hdr: false, colorGamut: 'srgb' },
      { width: 1920, height: 1200, taskBar: 28, dpr: 1, hdr: false, colorGamut: 'srgb' }
    ],
    webgl: { vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: 'Google Inc. (Intel)', unmaskedRenderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)', maxTextureSize: 16384, maxViewportDims: [16384, 16384] },
    fonts: [...LINUX_BASE_FONTS], sampleRate: 44100
  }
];

type StoredHardware = HardwareSignatureInput & { version: number; profile: string; templateId?: string };

interface UsageCounts {
  sigs: Map<string, number>;
  screens: Map<string, number>;
  templates: Map<string, number>;
}
const count = (counts: Map<string, number>, key: string) => { counts.set(key, (counts.get(key) ?? 0) + 1); };
const screenKey = (screen: { width: number; height: number; dpr: number }) => `${screen.width}x${screen.height}@${screen.dpr}`;

function recordPersonaFile(file: string, excludeProfile: string | undefined, usage: UsageCounts): void {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredHardware>;
    if (!parsed || parsed.version !== 1 || !parsed.os || !parsed.webgl || !parsed.screen) return;
    if (excludeProfile && parsed.profile === excludeProfile) return;
    count(usage.sigs, hardwareSignature(parsed as StoredHardware));
    count(usage.screens, screenKey(parsed.screen));
    if (parsed.templateId) count(usage.templates, parsed.templateId);
  } catch { /* ignore unreadable or non-persona files */ }
}

/** Scan existing profile folders under `profilesRoot` to count hardware signatures for sampling without replacement. */
function scanHardwareUsage(profilesRoot?: string, excludeProfile?: string): UsageCounts {
  const usage: UsageCounts = { sigs: new Map(), screens: new Map(), templates: new Map() };
  if (!profilesRoot || !existsSync(profilesRoot)) return usage;
  const seen = new Set<string>();
  const scanDir = (dir: string, depth: number) => {
    const file = join(dir, 'persona.json');
    if (!seen.has(file) && existsSync(file)) {
      seen.add(file);
      recordPersonaFile(file, excludeProfile, usage);
    }
    if (depth <= 0) return;
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const next = join(dir, entry.name);
      scanDir(next, entry.name === 'profiles' ? depth : depth - 1);
    }
  };
  scanDir(profilesRoot, 1);
  return usage;
}

/** Filter templates to the target OS family; on Windows 11 hosts, exclude legacy Win10 templates (#97). */
export function templatesForOs(targetFamily: HostOsFamily, hostFamily: HostOsFamily, hostPlatform?: NodeJS.Platform, hostRelease?: string): DeviceTemplate[] {
  const matching = REAL_DEVICE_TEMPLATES.filter(t => personaOsToFamily(t.os) === targetFamily);
  if (targetFamily === 'windows' && hostFamily === 'windows' && isWindows11Host(hostPlatform, hostRelease)) {
    const win11 = matching.filter(t => t.windowsVersion !== 10);
    if (win11.length) return win11;
  }
  return matching;
}

export interface CandidateHardware {
  template: DeviceTemplate;
  screen: ScreenSpec;
  cpu: number;
  mem: number;
  sig: string;
}

/** Every whole device a new persona can be: a template with one of its screens, core counts and memory sizes. */
function candidatesOf(templates: DeviceTemplate[]): CandidateHardware[] {
  return templates.flatMap(template => template.screens.flatMap(screen => template.hardwareConcurrency.flatMap(cpu => template.deviceMemory.map(mem => ({
    template, screen, cpu, mem,
    sig: hardwareSignature({
      os: template.os, architecture: template.architecture, webgl: template.webgl,
      screen: { width: screen.width, height: screen.height, dpr: screen.dpr }, hardwareConcurrency: cpu, deviceMemory: mem
    })
  })))));
}

/**
 * The templates of a machine whose card is known: the one with that card (#213: a page can tell every other from the
 * function that names it), or with `another` those of the other cards that agree with WebGPU: on Windows one per card
 * of the architecture, on macOS the Apple chips. Where there is no other, its own again.
 */
export function templatesForGpu(templates: DeviceTemplate[], gpu: HostGpu, another = false): { templates: DeviceTemplate[]; basis: 'family' | 'host' } {
  const windows = templates.find(item => item.os === 'Windows'), macs = gpu.family?.vendor === 'apple' && templates.every(item => item.os === 'macOS');
  const choices = windows && gpuChoices(gpu.family), sized = choices ? { hardwareConcurrency: [...choices.cores], deviceMemory: [8] } : {};
  if (another && macs) return { basis: 'family', templates };
  if (another && windows && choices && gpu.family) {
    const { vendor, architecture } = gpu.family;
    return {
      basis: 'family',
      templates: choices.devices.map(device => ({ ...windows, ...sized, id: `win-${architecture}-${device.deviceId.toString(16)}`, webgl: { ...windows.webgl, ...angleStrings(vendor, device) } }))
    };
  }
  const chip = macs && /Apple M\d+/.exec(gpu.renderer)?.[0];
  const base = windows ?? (macs ? templates.find(item => chip && item.webgl.unmaskedRenderer.includes(chip)) ?? templates[templates.length - 1] : templates[0]);
  return { basis: 'host', templates: [{ ...base, ...sized, id: `${base.id.split('-')[0]}-own`, webgl: { ...base.webgl, unmaskedVendor: gpu.vendor, unmaskedRenderer: gpu.renderer } }] };
}

export interface PickDeviceInput {
  templates: DeviceTemplate[]; hostGpu?: HostGpu; profilesRoot?: string; excludeProfile?: string; rand: () => number;
  /** Another card of its architecture than the machine's own. */
  another?: boolean;
  /** What the device already has, so it is compared with the others as it will be shown, and the cores it must not have. */
  has?: { screen: { width: number; height: number; dpr: number }; deviceMemory?: number; notCores?: number };
}

function withWhatItHas(item: DeviceTemplate, { screen, deviceMemory, notCores }: NonNullable<PickDeviceInput['has']>): DeviceTemplate {
  const cores = item.hardwareConcurrency.filter(count => count !== notCores);
  return {
    ...item, screens: [{ ...item.screens[0], width: screen.width, height: screen.height, dpr: screen.dpr }],
    ...(deviceMemory ? { deviceMemory: [deviceMemory] } : {}), ...(cores.length ? { hardwareConcurrency: cores } : {})
  };
}

/** A whole device for a new persona, the least used among the profiles beside it. */
export function pickDevice(input: PickDeviceInput): CandidateHardware & { gpu: PersonaGpu } {
  const known = input.hostGpu ? templatesForGpu(input.templates, input.hostGpu, input.another) : undefined;
  const { has } = input, templates = (known?.templates ?? input.templates).map(item => has ? withWhatItHas(item, has) : item);
  const chosen = pickLeastUsed(candidatesOf(templates), scanHardwareUsage(input.profilesRoot, input.excludeProfile), input.rand);
  return { ...chosen, gpu: known ? { basis: known.basis, ...input.hostGpu?.family, ...(input.another ? {} : { own: true }) } : { basis: 'unsettled' } };
}

/** Of the devices no other profile has, one with the rarest screen: before the first launch the card, and with it the whole device, is not known. */
function pickLeastUsed(all: CandidateHardware[], usage: UsageCounts, rand: () => number): CandidateHardware {
  const least = (left: CandidateHardware[], used: (item: CandidateHardware) => number | undefined) => {
    const fewest = Math.min(...left.map(item => used(item) ?? 0));
    return left.filter(item => (used(item) ?? 0) === fewest);
  };
  const balanced = [(item: CandidateHardware) => usage.sigs.get(item.sig), (item: CandidateHardware) => usage.screens.get(screenKey(item.screen)), (item: CandidateHardware) => usage.templates.get(item.template.id)].reduce(least, all);
  return balanced[Math.floor(rand() * balanced.length) % balanced.length];
}
