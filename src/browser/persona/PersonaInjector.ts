import { layer } from '../../core/experiment.js';
import type { DevicePersona } from './PersonaCatalog.js';
import { withChromeVersion, type LanguageOverride, type UaMetadata, type UserAgentOverride } from './engineUa.js';
import { geolocationOverride } from './personaCoords.js';
import { phoneCommands, phoneMetrics } from './phonePersona.js';

/** Emulation.setDeviceMetricsOverride for a persona: the viewport is left as it is (0 x 0), DPR and screen are the persona's. */
export interface PersonaDeviceMetrics { width: 0; height: 0; deviceScaleFactor: number; mobile: false; screenWidth: number; screenHeight: number; screenOrientation?: undefined }

export interface PersonaCdpOverrides {
  userAgentOverride: UserAgentOverride | LanguageOverride;
  /** Absent when the persona keeps the host's geo: the engine's own time zone and locale stay. */
  timezoneId?: string;
  /** Absent as well when the browser itself has it: it says so in every process from the first moment (#513). */
  locale?: string;
  hardwareConcurrency: number;
  /** A phone has its own viewport; any other device the window's. */
  deviceMetrics: PersonaDeviceMetrics | ReturnType<typeof phoneMetrics>;
  /** Emulation.setGeolocationOverride: the persona's own point, or none of the fields for "position unavailable" (#80). */
  geolocationOverride?: ReturnType<typeof geolocationOverride>;
}

export interface PersonaInjectOptions {
  /**
   * Enable Canvas / Audio / ClientRects / Font JS noise shims (compat/degraded mode only).
   * Default is `false` on real same-OS Chrome / Edge so real hardware stays lie-free (#97).
   */
  compatNoise?: boolean;
}

/** Whether a persona presents its own time zone and languages (false: geo "host", the machine's own stay untouched). */
export function ownsGeo(persona: DevicePersona): boolean { return persona.geo.source !== 'host'; }

/** Everything `Sec-CH-UA-*` and `getHighEntropyValues` tell; a phone names its model and no architecture. */
function clientHints(persona: DevicePersona): UaMetadata {
  const { phone } = persona;
  return {
    brands: persona.brands,
    fullVersionList: persona.fullVersionList,
    fullVersion: persona.chromeFullVersion,
    platform: persona.os,
    // Chrome on Linux sends an empty platform version (GetPlatformVersion); a stored persona still carries a kernel's.
    platformVersion: persona.os === 'Linux' ? '' : persona.platformVersion,
    architecture: persona.architecture,
    model: phone?.model ?? '',
    mobile: Boolean(phone),
    bitness: phone ? '' : '64',
    wow64: false,
    formFactors: [phone ? 'Mobile' : 'Desktop']
  };
}

/**
 * CDP-first overrides of a persona (#97). `acceptLanguage` is the plain language list: Chromium adds q-values itself.
 */
export function personaCdpOverrides(persona: DevicePersona): PersonaCdpOverrides {
  const geo = ownsGeo(persona);
  // Overridden languages move Accept-Language up to the User-Agent in every request, where no Chrome sends it (measured on
  // 159); those the browser was started with stay in their place.
  const languages = geo && !persona.browserHasLanguages ? { acceptLanguage: persona.geo.languages.join(',') } : {};
  const place = geo ? geolocationOverride(persona.geo) : undefined;
  return {
    userAgentOverride: persona.engineOwnsUa ? { userAgent: '', ...languages } : {
      userAgent: withChromeVersion(persona.userAgent, persona.chromeFullVersion),
      platform: persona.platform,
      ...languages,
      userAgentMetadata: clientHints(persona)
    },
    // A browser that has the zone itself needs it all the same: a renderer process is told of it some milliseconds after it
    // begins, and the first script of a frame of another site can be faster (measured on 159: 123 of 200, with no session).
    ...(geo ? { timezoneId: persona.geo.timezone, ...(persona.saysItself?.includes('locale') ? {} : { locale: persona.geo.locale }) } : {}),
    hardwareConcurrency: persona.hardwareConcurrency,
    deviceMetrics: persona.phone ? phoneMetrics(persona.phone) : { width: 0, height: 0, deviceScaleFactor: persona.windowHasDpr ? 0 : persona.screen.dpr, mobile: false, screenWidth: persona.screen.width, screenHeight: persona.screen.height },
    ...(place ? { geolocationOverride: place } : {})
  };
}

/** Where the persona is. Chrome keeps these for a whole renderer process, as long as the document whose session set them first is there. */
export function placeOverrides(persona: DevicePersona): Array<[method: string, params: Record<string, unknown>]> {
  const { timezoneId, locale } = personaCdpOverrides(persona);
  return [
    ...(timezoneId && layer('persona.timezone') ? [['Emulation.setTimezoneOverride', { timezoneId }] as [string, Record<string, unknown>]] : []),
    ...(locale && layer('persona.locale') ? [['Emulation.setLocaleOverride', { locale }] as [string, Record<string, unknown>]] : [])
  ];
}

/** The overrides Chrome keeps for more than the session that sets them (targetOwners.ts). `whole`: those of a renderer process too. */
export function sharedOverrides(persona: DevicePersona, whole: boolean): Array<[method: string, params: Record<string, unknown>]> {
  const { userAgentOverride } = personaCdpOverrides(persona);
  return [
    ...(layer('persona.user-agent') ? [['Emulation.setUserAgentOverride', { ...userAgentOverride }] as [string, Record<string, unknown>]] : []),
    ...(whole ? placeOverrides(persona) : [])
  ];
}

type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/**
 * The persona on one DevTools target, below JavaScript (#144): everything Chrome has a control for is set there, so a
 * page finds no replaced getter and frames, workers and request headers get the same values. Workers take the same
 * User-Agent, languages and core count as pages; time zone and locale reach them from the page. A service worker can run in
 * a process without a page of ours, and has to be told. Resolves to whether the
 * User-Agent override, the one every target needs, was accepted.
 */
export async function applyPersonaCdpOverrides(send: Send, persona: DevicePersona, targetType: 'page' | 'iframe' | 'worker' | 'service_worker' = 'page'): Promise<boolean> {
  const cdp = personaCdpOverrides(persona);
  const optional = (method: string, params: object) => send(method, { ...params }).catch(() => undefined);
  const identity = !layer('persona.user-agent') ? Promise.resolve(true) : send('Emulation.setUserAgentOverride', { ...cdp.userAgentOverride }).then(() => true, () => false);
  const cores = !layer('persona.cores') ? undefined : optional('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: cdp.hardwareConcurrency });
  if (targetType === 'worker') { await cores; return identity; }
  const place = placeOverrides(persona).map(([method, params]) => optional(method, params));
  if (targetType === 'service_worker') { await Promise.all([cores, ...place]); return identity; }
  await Promise.all([
    cores,
    ...place,
    ...(cdp.geolocationOverride && layer('persona.geolocation') ? [optional('Emulation.setGeolocationOverride', cdp.geolocationOverride)] : []),
    ...(!layer('persona.screen') ? [] : persona.phone ? phoneCommands(persona.phone, targetType).map(([method, params]) => optional(method, params))
      : targetType === 'page' && !persona.saysItself?.includes('screen') ? [optional('Emulation.setDeviceMetricsOverride', cdp.deviceMetrics)] : [])
  ]);
  return identity;
}

/**
 * The one value Chrome has no control for: the card WebGL names (#144). The native `getParameter` stays in place inside
 * a Proxy, so wrong receivers, errors, name, length and the missing `prototype` are its own; only the two strings of
 * WEBGL_debug_renderer_info change, and only once a page has enabled it. What still tells: Function.prototype.toString
 * prints a Proxy without the function's name.
 */
const ENGINE_GPU_JS = `
  const call = Reflect.apply, starts = String.prototype.startsWith;
  for (const Gl of [G.WebGLRenderingContext, G.WebGL2RenderingContext]) {
    const own = Gl && Object.getOwnPropertyDescriptor(Gl.prototype, 'getParameter');
    if (!own) continue;
    own.value = new Proxy(own.value, { apply(native, self, args) {
      const value = call(native, self, args);
      if (typeof value !== 'string') return value;
      return call(starts, value, ['ANGLE (']) ? P.renderer : call(starts, value, ['Google Inc. (']) ? P.vendor : value;
    } });
    Object.defineProperty(Gl.prototype, 'getParameter', own);
  }`;

/** The first Chromium whose device metrics reach cross-site frames (measured: 149 and 156 do not, 159 does). */
const FRAMES_FOLLOW_SCREEN = 159;

function frameScreenScript(persona: DevicePersona): string {
  const { width, height, dpr } = persona.screen, { phone } = persona;
  // Without `dpr` the frame's own is right: it has the window's.
  const P = JSON.stringify({ screen: { width, height, availWidth: width, availHeight: height, ...(persona.windowHasDpr ? {} : { dpr }), ...(phone ? { held: phoneMetrics(phone).screenOrientation.angle ? ['landscape-primary', 90] : ['portrait-primary', 0] } : {}) } });
  return `(() => {\n  const P = ${P};${PERSONA_PRELUDE_JS}${PERSONA_SCREEN_JS}\n})();\n`;
}

/**
 * The init script of a persona on a Chromium engine: its card, and nothing when that is the host's own. On an engine
 * before 159 a cross-site frame also needs the screen by script. `windowScale`: the scale of a window that cannot have
 * the persona's own (Electron's); from any but 1 and 2 Chrome gives 1.4999999330593994 for 1.5, so a page gets it too.
 */
export function buildEngineInitScript(persona: DevicePersona, targetType: 'page' | 'iframe' | 'worker' = 'page', windowScale = 1): string {
  const connection = persona.phone ? CONNECTION_JS : '';
  if (persona.noiseMode === 'compat' || persona.byScript) return buildPersonaInitScript(persona) + connection;
  const inexact = windowScale !== 1 && windowScale !== 2 && !persona.windowHasDpr;
  const early = targetType === 'iframe' && Number(persona.chromeMajor) < FRAMES_FOLLOW_SCREEN && !persona.saysItself?.includes('screen');
  const screen = early || !persona.phone && inexact && targetType !== 'worker' ? frameScreenScript(persona) : '';
  return screen + (persona.kernelOwns?.includes('kernel.webglFamilies') ? '' : gpuScript(persona)) + (persona.memoryIsSet ? navigatorScript('deviceMemory', persona.deviceMemory) : '')
    + (persona.phone || persona.allowCrossOs ? navigatorScript('platform', persona.platform, true) : '') + connection;
}

/**
 * Chrome has no control for memory either, and none that holds for the platform: Emulation's `platform` does not reach
 * workers, and a page loses it for a moment whenever any DevTools session of its tab ends, which its first script can hit
 * (measured on 159). Such a getter stays inside a Proxy like `getParameter`. One that already answers right is left
 * alone, unless it answers right only for now (`always`).
 */
function navigatorScript(name: 'deviceMemory' | 'platform', value: number | string, always = false): string {
  return `(() => {
  const call = Reflect.apply, proto = (globalThis.Navigator || globalThis.WorkerNavigator).prototype;
  const name = ${JSON.stringify(name)}, value = ${JSON.stringify(value)}, own = Object.getOwnPropertyDescriptor(proto, name);
  if (!own || !own.get${always ? '' : ' || call(own.get, navigator, []) === value'}) return;
  own.get = new Proxy(own.get, { apply(native, self, args) { call(native, self, args); return value; } });
  Object.defineProperty(proto, name, own);
})();`;
}

/**
 * A phone is on Wi-Fi, which a computer's own network is most like. DevTools can say so (Network.overrideNetworkState), but
 * not so that it holds: the pages of a renderer process share one state, which goes back to the computer's whenever any
 * session of theirs ends, and in the next document when one of them has said nothing yet. The page hears of both
 * (measured on 159). So nothing is said there, and speed and latency are this computer's own. Without a network a phone
 * says so too.
 */
const CONNECTION_JS = `(() => {
  const call = Reflect.apply, proto = globalThis.NetworkInformation && NetworkInformation.prototype, own = proto && Object.getOwnPropertyDescriptor(proto, 'type');
  if (!own || !own.get) return;
  own.get = new Proxy(own.get, { apply(native, self, args) { return call(native, self, args) === 'none' ? 'none' : 'wifi'; } });
  Object.defineProperty(proto, 'type', own);
})();`;

function gpuScript(persona: DevicePersona): string {
  if (!layer('persona.webgl') || persona.gpu && persona.gpu.basis !== 'family' && persona.gpu.basis !== 'set') return '';
  const payload = JSON.stringify({ vendor: persona.webgl.unmaskedVendor, renderer: persona.webgl.unmaskedRenderer });
  return `(() => {\n  const P = ${payload}, G = globalThis;${ENGINE_GPU_JS}\n})();`;
}

/**
 * Trace-free prelude (#97): all state stays inside closure WeakMap/WeakSet.
 * Never defines any `__wm*` property on `window`, `globalThis`, `Function.prototype.toString`, or built-in prototypes.
 */
const PERSONA_PRELUDE_JS = `
  const G = typeof globalThis !== 'undefined' ? globalThis : window;
  const nativeStrings = new WeakMap();
  const origToString = Function.prototype.toString;
  const wrappedToString = function toString() {
    return nativeStrings.has(this) ? nativeStrings.get(this) : origToString.call(this);
  };
  nativeStrings.set(wrappedToString, 'function toString() { [native code] }');
  try { Object.defineProperty(Function.prototype, 'toString', { value: wrappedToString, configurable: true, writable: true }); } catch {}
  const defGetter = (proto, prop, fn) => {
    if (!proto) return;
    try {
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || desc.configurable === false) return;
      Object.defineProperty(fn, 'name', { value: 'get ' + prop, configurable: true });
      nativeStrings.set(fn, 'function get ' + prop + '() { [native code] }');
      Object.defineProperty(proto, prop, { get: fn, configurable: true, enumerable: true });
    } catch {}
  };
  const defOwnGetter = (obj, prop, fn) => {
    try {
      const desc = Object.getOwnPropertyDescriptor(obj, prop) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(obj), prop);
      if (desc && desc.configurable === false) return;
      Object.defineProperty(fn, 'name', { value: 'get ' + prop, configurable: true });
      nativeStrings.set(fn, 'function get ' + prop + '() { [native code] }');
      Object.defineProperty(obj, prop, { get: fn, set: desc && desc.set, configurable: true, enumerable: true });
    } catch {}
  };
  const wrapMethod = (proto, prop, factory) => {
    if (!proto || typeof proto[prop] !== 'function') return;
    try {
      const orig = proto[prop];
      const fn = factory(orig);
      Object.defineProperty(fn, 'name', { value: prop, configurable: true });
      Object.defineProperty(fn, 'length', { value: orig.length, configurable: true });
      nativeStrings.set(fn, 'function ' + prop + '() { [native code] }');
      Object.defineProperty(proto, prop, { value: fn, configurable: true, writable: true });
    } catch {}
  };`;

const PERSONA_NAV_JS = `
  const navProto = typeof Navigator !== 'undefined' ? Navigator.prototype : (typeof WorkerNavigator !== 'undefined' ? WorkerNavigator.prototype : null);
  defGetter(navProto, 'platform', () => P.platform);
  defGetter(navProto, 'hardwareConcurrency', () => P.cores);
  defGetter(navProto, 'deviceMemory', () => P.memory);
  defGetter(navProto, 'maxTouchPoints', () => P.touch);
  if (P.languages) {
    defGetter(navProto, 'languages', () => P.languages.slice());
    defGetter(navProto, 'language', () => P.languages[0]);
  }
  defGetter(navProto, 'webdriver', () => false);`;

/** Screen, DPR and their media queries; only the members `P.screen` has are touched. */
const PERSONA_SCREEN_JS = `
  if (typeof Screen !== 'undefined') {
    for (const [k, v] of [['width', P.screen.width], ['height', P.screen.height], ['availWidth', P.screen.availWidth], ['availHeight', P.screen.availHeight], ['colorDepth', P.screen.colorDepth], ['pixelDepth', P.screen.colorDepth]]) {
      if (v !== undefined) defGetter(Screen.prototype, k, () => v);
    }
    if (P.screen.held) {
      defGetter(ScreenOrientation.prototype, 'type', () => P.screen.held[0]);
      defGetter(ScreenOrientation.prototype, 'angle', () => P.screen.held[1]);
      if ('orientation' in window) defOwnGetter(window, 'orientation', () => P.screen.held[1]);
    }
  }
  if (P.screen.dpr !== undefined && typeof Window !== 'undefined' && typeof window !== 'undefined') {
    defOwnGetter(window, 'devicePixelRatio', () => P.screen.dpr);
    const dprFeature = new RegExp(String.raw\`\\(\\s*(?:-webkit-)?(min-|max-)?(?:-moz-)?(resolution|device-pixel-ratio)\\s*:\\s*([\\d.]+)\\s*(dppx|x|dpi|dpcm)?\\s*\\)\`, 'gi');
    const dprQuery = q => q.replace(dprFeature, (_m, bound, feature, num, unit) => {
      const value = feature.toLowerCase() === 'resolution' ? (unit === 'dpi' ? num / 96 : unit === 'dpcm' ? num * 2.54 / 96 : Number(num)) : Number(num);
      const dpr = P.screen.dpr;
      const ok = bound === 'min-' ? dpr >= value - 1e-6 : bound === 'max-' ? dpr <= value + 1e-6 : Math.abs(dpr - value) < 1e-6;
      return ok ? '((min-width: 0px))' : '((max-width: 0px) and (min-width: 1px))';
    });
    wrapMethod(window, 'matchMedia', orig => function (query) {
      const res = orig.call(this, query);
      const q = String(query || '').toLowerCase();
      if (q.includes('resolution') || q.includes('device-pixel-ratio')) {
        try { const alt = orig.call(this, dprQuery(q)); Object.defineProperty(res, 'matches', { get: () => alt.matches, configurable: true }); } catch {}
      } else if (P.screen.colorGamut !== undefined && q.includes('color-gamut')) {
        const ok = (q.includes('p3') && P.screen.colorGamut === 'p3') || q.includes('srgb');
        try { Object.defineProperty(res, 'matches', { get: () => ok, configurable: true }); } catch {}
      } else if (P.screen.hdr !== undefined && q.includes('dynamic-range')) {
        const ok = q.includes('high') ? P.screen.hdr : true;
        try { Object.defineProperty(res, 'matches', { get: () => ok, configurable: true }); } catch {}
      }
      return res;
    });
  }`;

const PERSONA_WEBGL_JS = `
  for (const Gl of [G.WebGLRenderingContext, G.WebGL2RenderingContext].filter(Boolean)) {
    wrapMethod(Gl.prototype, 'getParameter', orig => function (param) {
      if (param === 37445) return P.webgl.unmaskedVendor;
      if (param === 37446) return P.webgl.unmaskedRenderer;
      if (param === 3379) return P.webgl.maxTextureSize;
      if (param === 3386 && Array.isArray(P.webgl.maxViewportDims) && typeof Int32Array !== 'undefined') return new Int32Array(P.webgl.maxViewportDims);
      return orig.call(this, param);
    });
  }`;

/**
 * Explicit compatibility-mode noise shims (OFF by default on real same-OS Chrome/Edge).
 * Fixes both self-exposing flaws (#97):
 * 1) Canvas toDataURL clones to a scratch canvas so the source pixel (0,0) is never mutated (100% idempotent).
 * 2) getBoundingClientRect and getClientRects apply the exact same offset so rect[0] agrees with bounding rect.
 * 3) AudioBuffer channel tracking uses a closure WeakSet (zero __wm* properties).
 */
const PERSONA_COMPAT_NOISE_JS = `
  if (typeof HTMLCanvasElement !== 'undefined' && typeof document !== 'undefined') {
    const d = ((P.canvasSeed & 15) % 3) - 1;
    wrapMethod(HTMLCanvasElement.prototype, 'toDataURL', orig => function (...args) {
      try {
        const ctx = this.getContext && this.getContext('2d');
        if (ctx && d !== 0 && this.width > 0 && this.height > 0 && this.width <= 1024 && this.height <= 1024) {
          const clone = document.createElement('canvas');
          clone.width = this.width;
          clone.height = this.height;
          const cctx = clone.getContext('2d');
          if (cctx) {
            cctx.drawImage(this, 0, 0);
            const img = cctx.getImageData(0, 0, 1, 1);
            img.data[0] = Math.max(0, Math.min(255, img.data[0] + d));
            cctx.putImageData(img, 0, 0);
            return orig.apply(clone, args);
          }
        }
      } catch {}
      return orig.apply(this, args);
    });
  }
  if (typeof AudioBuffer !== 'undefined') {
    const noisedChannels = new WeakSet();
    wrapMethod(AudioBuffer.prototype, 'getChannelData', orig => function (ch) {
      const arr = orig.call(this, ch);
      if (arr && arr.length > 0 && !noisedChannels.has(arr)) {
        noisedChannels.add(arr);
        arr[0] = arr[0] + (((P.audioSeed % 97) - 48) * 1e-7);
      }
      return arr;
    });
  }
  if (typeof Element !== 'undefined') {
    const eps = ((P.rectsSeed % 17) - 8) * 1e-4;
    const shiftRect = r => (typeof DOMRect !== 'undefined' ? new DOMRect(r.x + eps, r.y + eps, r.width, r.height) : r);
    wrapMethod(Element.prototype, 'getBoundingClientRect', orig => function () {
      return shiftRect(orig.call(this));
    });
    wrapMethod(Element.prototype, 'getClientRects', orig => function () {
      const list = orig.call(this);
      if (!list) return list;
      const rects = [];
      for (let i = 0; i < list.length; i++) rects.push(shiftRect(list[i]));
      const out = {};
      for (let i = 0; i < rects.length; i++) out[i] = rects[i];
      Object.defineProperty(out, 'length', { value: rects.length, enumerable: false });
      Object.defineProperty(out, 'item', { value: idx => rects[idx] ?? null, enumerable: false });
      Object.defineProperty(out, Symbol.iterator, { value: () => rects[Symbol.iterator](), enumerable: false });
      return out;
    });
  }`;

/** Everything by script: Gecko engines, which take no DevTools overrides, and `noiseMode: "compat"`. */
export function buildPersonaInitScript(persona: DevicePersona, options: PersonaInjectOptions = {}): string {
  // A kernel that adds canvas and audio noise itself (#99) gets no second layer of it by script.
  const kernelNoise = ['kernel.canvasNoise', 'kernel.audioNoise'].every(name => persona.kernelOwns?.includes(name));
  const enableNoise = !kernelNoise && Boolean(options.compatNoise ?? (persona.noiseMode === 'compat'));
  const payload = JSON.stringify({
    platform: persona.platform,
    cores: persona.hardwareConcurrency,
    memory: persona.deviceMemory,
    touch: persona.maxTouchPoints,
    languages: ownsGeo(persona) ? persona.geo.languages : null,
    screen: persona.screen,
    webgl: persona.webgl,
    ...(enableNoise ? {
      audioSeed: persona.audio.noiseSeed,
      canvasSeed: persona.canvasNoiseSeed,
      rectsSeed: persona.rectsNoiseSeed
    } : {})
  });
  const parts = [PERSONA_PRELUDE_JS, PERSONA_NAV_JS, PERSONA_SCREEN_JS, ...(persona.kernelOwns?.includes('kernel.webglFamilies') ? [] : [PERSONA_WEBGL_JS])];
  if (enableNoise) parts.push(PERSONA_COMPAT_NOISE_JS);
  return `(() => {\n  const P = ${payload};\n${parts.join('\n')}\n})();`;
}
