import { diagnosticGpuFamily } from '../../core/gpuFamilies.js';
import type { ProbeCheck } from '../../core/personaSpec.js';
import type { FixtureRequestLog } from './probeFixture.js';

export interface EnvMeasurement {
  origin?: string | null;
  originAgentCluster?: boolean | null;
  crossOrigin?: boolean;
  unavailable?: boolean;
  error?: string;
  ua: string;
  platform: string;
  hardwareConcurrency: number;
  deviceMemory: number | null;
  language: string;
  languages: string[];
  timezone: string;
  webdriver?: boolean;
  maxTouchPoints?: number;
  /** Media features of the pointer: "pointer coarse", "hover none" and what a mouse would add. */
  media?: Record<string, boolean> | null;
  orientation?: string | null;
  connection?: { type?: string; effectiveType?: string } | null;
  uaData?: {
    brands?: Array<{ brand: string; version: string }>;
    mobile?: boolean;
    platform?: string | null;
    highEntropy?: {
      formFactors?: string[];
      model?: string;
      bitness?: string;
      platform?: string;
      platformVersion?: string;
      architecture?: string;
      fullVersionList?: Array<{ brand: string; version: string }>;
    };
    error?: string;
  } | null;
  screen?: { width: number; height: number; availWidth: number; availHeight: number; colorDepth: number } | null;
  dpr?: number | null;
  webgl?: { vendor: string; renderer: string } | null;
  webgpu?: { vendor: string; architecture: string } | null;
  window?: { width: number; height: number } | null;
  matchMedia?: { dprMatches: boolean | null; dprExceedsMatches: boolean | null };
}

/** What the doctor asks of a page on a phone only (#181). */
export interface PhoneMeasurement {
  /** Interfaces of a computer's Chrome that a page still finds. */
  desktopOnly: string[];
  /** Interfaces of a phone's Chrome that it does not. */
  missing: string[];
  orientationEvent: boolean;
  gravity: number[] | null;
}

export interface NativesMeasurement { checked: number; replaced: string[] }

/** Natives a persona replaces on purpose, with the reason. Anything else that differs from the engine's is a failure (#144). */
const KNOWN_REPLACED: Readonly<Record<string, string>> = {
  getParameter: 'Chrome has no control for the card WebGL names',
  deviceMemory: 'Chrome has no control for memory; only with device.memory',
  platform: 'Chrome\'s own control lets go of it for a moment whenever a DevTools session ends; only for a device of another system'
};

function checkNatives(natives: NativesMeasurement): ProbeCheck {
  const unknown = natives.replaced.filter(name => !Object.hasOwn(KNOWN_REPLACED, name));
  const known = [...new Set(natives.replaced)].filter(name => Object.hasOwn(KNOWN_REPLACED, name));
  const note = known.length ? `; replaced on purpose: ${known.map(name => `${name} (${KNOWN_REPLACED[name]})`).join(', ')}` : '';
  return {
    id: 'natives', status: unknown.length ? 'fail' : 'pass',
    detail: unknown.length ? `replaced browser functions a page can find: ${unknown.join(', ')}${note}` : `${natives.checked} browser functions checked${note || '; all are the engine\'s own'}`,
    actual: natives.replaced, expected: known
  };
}

/** WebGL names the card, WebGPU its architecture: they must be the same family. */
function checkGpuAgreement(main: EnvMeasurement): ProbeCheck {
  const id = 'gpu_agreement', { webgl, webgpu } = main;
  if (!webgl || !webgpu?.architecture) return { id, status: 'not_verified', detail: `${webgl ? 'WebGPU' : 'WebGL'} gives no card on this engine` };
  const family = diagnosticGpuFamily(webgl.renderer);
  if (!family) return { id, status: 'not_verified', detail: `no architecture known for "${webgl.renderer}"`, actual: webgpu };
  const ok = family.vendor === webgpu.vendor && family.architecture === webgpu.architecture;
  return {
    id, status: ok ? 'pass' : 'fail',
    detail: ok ? `WebGL "${webgl.renderer}" and WebGPU ${webgpu.vendor}/${webgpu.architecture} are one family` : `WebGL names a ${family.vendor}/${family.architecture} card, WebGPU says ${webgpu.vendor}/${webgpu.architecture}; profiles --retire gives this profile a card that agrees`,
    actual: webgpu, expected: family
  };
}

function checkRequests(main: EnvMeasurement, requests: readonly FixtureRequestLog[]): ProbeCheck {
  const id = 'request_parity', wrong = new Set<string>();
  // Another profile opens /storage for the isolation check.
  const seen = requests.filter(item => item.userAgent && item.path !== '/favicon.ico' && item.path !== '/storage');
  if (!seen.length) return { id, status: 'not_verified', detail: 'no request reached the fixture' };
  for (const item of seen) {
    if (item.userAgent !== main.ua) wrong.add(`${item.path} User-Agent "${item.userAgent}"`);
    const languages = (item.acceptLanguage ?? '').split(',').map(part => part.split(';')[0].trim()).filter(Boolean);
    if (item.acceptLanguage && JSON.stringify(languages) !== JSON.stringify(main.languages)) wrong.add(`${item.path} Accept-Language "${item.acceptLanguage}"`);
  }
  return { id, status: wrong.size ? 'fail' : 'pass', detail: wrong.size ? `request headers differ from the page: ${[...wrong].join('; ')}` : `${seen.length} requests carry the page's User-Agent and languages`, actual: [...wrong], expected: [] };
}

function checkWindow(main: EnvMeasurement): ProbeCheck {
  const id = 'window_fits_screen', { screen, window } = main;
  if (!screen || !window) return { id, status: 'not_verified', detail: 'no window or screen size' };
  // A maximized window on Windows reaches a few pixels past its screen.
  const ok = window.width <= screen.width + 16 && window.height <= screen.height + 16;
  return { id, status: ok ? 'pass' : 'fail', detail: `window ${window.width}x${window.height} ${ok ? 'fits' : 'is larger than'} screen ${screen.width}x${screen.height}`, actual: window, expected: { width: screen.width, height: screen.height } };
}

/** Whether every surface a page can read tells of the same device (#144). */
export function coherenceChecks(main: EnvMeasurement, natives: NativesMeasurement, requests: readonly FixtureRequestLog[]): ProbeCheck[] {
  const page = requests.filter(r => !r.serviceRegistration);
  const checks = [checkNatives(natives), checkGpuAgreement(main), checkRequests(main, page), checkWindow(main)];
  // Registration is fetched by the browser, independently of the controlling document.
  // Report its headers separately so document requests retain their original strict check.
  const registrations = requests.filter(r => r.serviceRegistration);
  if (registrations.length) {
    const result = checkRequests(main, registrations);
    checks.push({...result, id:'service_worker_registration', status:result.status==='fail'?'warning':result.status,
      detail:'Service worker registration: '+result.detail});
  }
  return checks;
}
