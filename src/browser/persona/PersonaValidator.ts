import {
  CHROME_DEVICE_MEMORY_BUCKETS,
  hostOsFamily,
  isChromeDeviceMemoryBucket,
  personaOsToFamily,
  type EngineBrandFamily,
  type PersonaValidationCode,
  type PersonaValidationIssue,
  type PersonaValidationResult
} from '../../core/personaSpec.js';
import { ProfileConfigError } from '../../profiles.js';
import { isTimeZone, type DevicePersona } from './PersonaCatalog.js';
import type { PhoneLayout } from '../../core/phoneLayout.js';

const MAC_ONLY_FONTS = new Set(['PingFang SC', 'Hiragino Sans GB', 'SF Pro Text', 'Helvetica Neue']);
const WIN_ONLY_FONTS = new Set(['Segoe UI', 'Segoe UI Variable', 'Microsoft YaHei', 'SimSun', 'Cascadia Mono', 'Bahnschrift']);
const LINUX_ONLY_FONTS = new Set(['Ubuntu', 'Cantarell', 'DejaVu Sans', 'Liberation Sans']);
const CHROMIUM_ENGINES = new Set<EngineBrandFamily>(['chrome', 'edge', 'chromium', 'electron']);

export interface PersonaValidationOptions {
  /** Override host platform (defaults to process.platform). */
  hostPlatform?: NodeJS.Platform;
  /** Permit cross-OS persona explicitly (also honored if persona.allowCrossOs === true). */
  allowCrossOs?: boolean;
  /** Target engine running this persona (used for engine-brand consistency checks). */
  engine?: EngineBrandFamily;
  /** Optional browser window size to confirm it fits within screen work area. */
  windowSize?: { width: number; height: number };
}

export class PersonaValidationError extends ProfileConfigError {
  readonly issues: PersonaValidationIssue[];
  readonly codes: PersonaValidationCode[];

  constructor(profile: string, issues: PersonaValidationIssue[]) {
    const summary = issues.map(item => `[${item.code}] ${item.message}`).join('; ');
    super(`Persona validation failed for profile ${profile}: ${summary}`);
    this.name = 'ProfileConfigError';
    this.issues = issues;
    this.codes = [...new Set(issues.map(item => item.code))];
  }
}

function checkHostOs(persona: DevicePersona, options: PersonaValidationOptions, issues: PersonaValidationIssue[]): void {
  const host = hostOsFamily(options.hostPlatform);
  const actual = personaOsToFamily(persona.os);
  // A phone is never the computer it runs on, and was chosen as such (#181).
  const allowed = Boolean(options.allowCrossOs || persona.allowCrossOs || persona.phone);
  if (actual !== host && !allowed) {
    issues.push({
      code: 'CROSS_OS_DISALLOWED',
      field: 'os',
      message: `cross-OS persona (${persona.os}) mismatches host OS (${host}) without allowCrossOs: true`,
      actual: persona.os,
      expected: host
    });
  }
}

/** What a phone's surfaces must say together (#181); the first that does not is named and nothing is started. */
function checkPhoneCoherence(persona: DevicePersona, phone: PhoneLayout, push: (field: string, message: string) => void): void {
  if (persona.platform !== 'Linux armv81') push('platform', `platform ${persona.platform} conflicts with Android`);
  if (!/\(Linux; Android \d+; K\).* Mobile Safari\//.test(persona.userAgent)) push('userAgent', 'userAgent must declare Android and Mobile for a phone');
  if (persona.architecture) push('architecture', `Chrome for Android names no architecture, not "${persona.architecture}"`);
  if (!/^\d+\.\d+\.\d+$/.test(persona.platformVersion)) push('platformVersion', `"${persona.platformVersion}" is not an Android version`);
  if (persona.maxTouchPoints !== (phone.input === 'touch' ? 5 : 0)) push('maxTouchPoints', `${persona.maxTouchPoints} touch points conflict with input ${phone.input}`);
  if (persona.screen.width !== phone.screenWidth || persona.screen.height !== phone.screenHeight || persona.screen.dpr !== phone.dpr) push('screen', `screen conflicts with the ${phone.model} template`);
  if (phone.orientation === 'portrait' !== phone.screenHeight > phone.screenWidth) push('screen.orientation', `${phone.screenWidth}x${phone.screenHeight} is not ${phone.orientation}`);
  if (persona.deviceMemory > 8) push('deviceMemory', `Chrome for Android answers at most 8, not ${persona.deviceMemory}`);
}

function checkOsCoherence(persona: DevicePersona, issues: PersonaValidationIssue[]): void {
  const push = (field: string, message: string) => issues.push({ code: 'INVALID_OS_COHERENCE', field, message });
  if (persona.os === 'Windows') {
    if (persona.platform !== 'Win32') push('platform', `platform ${persona.platform} conflicts with Windows OS`);
    if (!persona.userAgent.includes('Windows NT')) push('userAgent', 'userAgent must declare Windows NT for Windows persona');
    if (persona.webgl.unmaskedRenderer.includes('Apple') || persona.webgl.unmaskedRenderer.includes('Mesa')) {
      push('webgl.unmaskedRenderer', `GPU renderer "${persona.webgl.unmaskedRenderer}" conflicts with Windows OS`);
    }
    if (persona.fonts.some(f => MAC_ONLY_FONTS.has(f) || LINUX_ONLY_FONTS.has(f))) {
      push('fonts', 'non-Windows font present on Windows persona');
    }
  } else if (persona.os === 'macOS') {
    if (persona.platform !== 'MacIntel') push('platform', `platform ${persona.platform} conflicts with macOS`);
    if (!persona.userAgent.includes('Macintosh')) push('userAgent', 'userAgent must declare Macintosh for macOS persona');
    if (persona.webgl.unmaskedRenderer.includes('Direct3D11') || persona.webgl.unmaskedRenderer.includes('Mesa')) {
      push('webgl.unmaskedRenderer', `GPU renderer "${persona.webgl.unmaskedRenderer}" conflicts with macOS persona`);
    }
    if (persona.fonts.some(f => WIN_ONLY_FONTS.has(f) || LINUX_ONLY_FONTS.has(f))) {
      push('fonts', 'non-macOS font present on macOS persona');
    }
  } else if (persona.os === 'Linux') {
    if (persona.platform !== 'Linux x86_64' && persona.platform !== 'Linux aarch64') {
      push('platform', `platform ${persona.platform} conflicts with Linux OS`);
    }
    if (!persona.userAgent.includes('Linux')) push('userAgent', 'userAgent must declare Linux for Linux persona');
    if (persona.webgl.unmaskedRenderer.includes('Direct3D11') || persona.webgl.unmaskedRenderer.includes('Apple')) {
      push('webgl.unmaskedRenderer', `GPU renderer "${persona.webgl.unmaskedRenderer}" conflicts with Linux persona`);
    }
    if (persona.fonts.some(f => WIN_ONLY_FONTS.has(f) || MAC_ONLY_FONTS.has(f))) {
      push('fonts', 'non-Linux font present on Linux persona');
    }
  } else if (persona.os === 'Android' && persona.phone) {
    checkPhoneCoherence(persona, persona.phone, push);
  } else {
    push('os', `unsupported persona OS "${String(persona.os)}"`);
  }
}

function checkEngineBrand(persona: DevicePersona, options: PersonaValidationOptions, issues: PersonaValidationIssue[]): void {
  const push = (field: string, message: string, actual?: unknown, expected?: unknown) =>
    issues.push({ code: 'INVALID_ENGINE_BRAND', field, message, actual, expected });
  const ua = persona.userAgent;
  const hasFirefoxUa = /\bFirefox\/\d+/i.test(ua) || /Gecko\/20100101/i.test(ua);
  const hasFirefoxBrand = persona.brands.some(b => /firefox|gecko/i.test(b.brand));
  const hasEdgeUa = /\bEdg\/\d+/i.test(ua);
  const hasEdgeBrand = persona.brands.some(b => b.brand === 'Microsoft Edge');
  const isGeckoEngine = options.engine === 'firefox' || options.engine === 'camoufox';

  if ((!options.engine || CHROMIUM_ENGINES.has(options.engine)) && (hasFirefoxUa || hasFirefoxBrand)) {
    push('userAgent', `Firefox/Gecko identity conflicts with ${options.engine ?? 'Chromium'} engine`, ua, options.engine ?? 'chromium');
  }
  if (options.engine === 'chrome' && (hasEdgeUa || hasEdgeBrand)) {
    push('brands', 'Microsoft Edge brand/UA conflicts with chrome engine', persona.brands, 'Google Chrome');
  }
  if (isGeckoEngine && (hasEdgeUa || hasEdgeBrand)) {
    push('brands', `Microsoft Edge brand/UA conflicts with ${options.engine} engine`, persona.brands, options.engine);
  }
  if (hasEdgeUa !== hasEdgeBrand) {
    push('brands', 'userAgent Edg/ token and Microsoft Edge UA-CH brand disagree', { hasEdgeUa, hasEdgeBrand });
  }
  if (!isGeckoEngine) {
    const hasChromiumBrand = persona.brands.some(b => (b.brand === 'Google Chrome' || b.brand === 'Microsoft Edge') && b.version === persona.chromeMajor);
    if (!hasChromiumBrand) {
      push('brands', 'userAgentMetadata brands missing matching Google Chrome / Microsoft Edge major version', persona.brands, persona.chromeMajor);
    }
    if (!ua.includes(`Chrome/${persona.chromeFullVersion}`) && !ua.includes(`Chrome/${persona.chromeMajor}.0.0.0 `)) {
      push('userAgent', 'userAgent Chrome version mismatches chromeFullVersion', ua, persona.chromeFullVersion);
    }
  }
}

function checkScreenAndHardware(persona: DevicePersona, options: PersonaValidationOptions, issues: PersonaValidationIssue[]): void {
  const s = persona.screen;
  if (s.width <= 0 || s.height <= 0 || s.availWidth <= 0 || s.availHeight <= 0 || s.availWidth > s.width || s.availHeight > s.height) {
    issues.push({
      code: 'INVALID_SCREEN_BOUNDS', field: 'screen',
      message: 'screen avail dimensions must be positive and cannot exceed total screen dimensions',
      actual: { width: s.width, height: s.height, availWidth: s.availWidth, availHeight: s.availHeight }
    });
  } else if (s.availWidth < Math.floor(s.width * 0.5) || s.availHeight < Math.floor(s.height * 0.5)) {
    issues.push({
      code: 'INVALID_SCREEN_BOUNDS', field: 'screen',
      message: 'screen work area is unrealistically small compared to total screen size',
      actual: { availWidth: s.availWidth, availHeight: s.availHeight }, expected: { minHeight: Math.floor(s.height * 0.5) }
    });
  }
  if (options.windowSize && (options.windowSize.width > s.availWidth || options.windowSize.height > s.availHeight)) {
    issues.push({
      code: 'INVALID_SCREEN_BOUNDS', field: 'windowSize',
      message: `window (${options.windowSize.width}x${options.windowSize.height}) exceeds screen work area (${s.availWidth}x${s.availHeight})`,
      actual: options.windowSize, expected: { availWidth: s.availWidth, availHeight: s.availHeight }
    });
  }
  // An external display on macOS can use 1x. Keep rejecting fractional scaling below 2x.
  if (s.dpr <= 0 || (persona.os === 'macOS' && s.dpr !== 1 && s.dpr < 2)) {
    issues.push({ code: 'INVALID_SCREEN_BOUNDS', field: 'screen.dpr', message: `screen DPR ${s.dpr} is inconsistent with ${persona.os}`, actual: s.dpr });
  }
  if (!isChromeDeviceMemoryBucket(persona.deviceMemory)) {
    issues.push({
      code: 'INVALID_DEVICE_MEMORY', field: 'deviceMemory',
      message: `deviceMemory ${persona.deviceMemory} is outside Chrome valid buckets [${CHROME_DEVICE_MEMORY_BUCKETS.join(', ')}]`,
      actual: persona.deviceMemory, expected: [...CHROME_DEVICE_MEMORY_BUCKETS]
    });
  }
  if (!Number.isInteger(persona.hardwareConcurrency) || persona.hardwareConcurrency < 2 || persona.hardwareConcurrency > 128) {
    issues.push({
      code: 'INVALID_HARDWARE_BOUNDS', field: 'hardwareConcurrency',
      message: `hardwareConcurrency (${persona.hardwareConcurrency}) must be an integer between 2 and 128`,
      actual: persona.hardwareConcurrency
    });
  }
}

function checkGeoClosure(persona: DevicePersona, issues: PersonaValidationIssue[]): void {
  const { timezone, locale, languages, acceptLanguage } = persona.geo;
  const push = (field: string, message: string, actual?: unknown, expected?: unknown) =>
    issues.push({ code: 'INVALID_GEO_CLOSURE', field, message, actual, expected });
  if (!timezone || !locale || !acceptLanguage || !languages.length) {
    push('geo', 'geo timezone, locale, languages and acceptLanguage must all be populated');
    return;
  }
  if (timezone !== 'UTC' && !isTimeZone(timezone)) {
    push('geo.timezone', `invalid IANA timezone "${timezone}"`, timezone);
  }
  const primaryLocale = locale.split(/[-_]/)[0].toLowerCase();
  const primaryLang = (languages[0] ?? '').split(/[-_]/)[0].toLowerCase();
  if (!primaryLocale || primaryLang !== primaryLocale) {
    push('geo.languages', `navigator.languages[0] (${languages[0]}) mismatches locale ${locale}`, languages[0], locale);
  }
  const acceptPrimary = acceptLanguage.split(',')[0].split(';')[0].trim().split(/[-_]/)[0].toLowerCase();
  if (!acceptPrimary || acceptPrimary !== primaryLocale) {
    push('geo.acceptLanguage', `Accept-Language (${acceptLanguage}) mismatches locale ${locale}`, acceptLanguage, locale);
  }
}

export function validatePersona(persona: DevicePersona, options: PersonaValidationOptions = {}): PersonaValidationResult {
  const issues: PersonaValidationIssue[] = [];
  checkHostOs(persona, options, issues);
  checkOsCoherence(persona, issues);
  checkEngineBrand(persona, options, issues);
  checkScreenAndHardware(persona, options, issues);
  checkGeoClosure(persona, issues);
  return { ok: issues.length === 0, errors: issues.map(item => item.message), issues };
}

export function assertValidPersona(persona: DevicePersona, options: PersonaValidationOptions = {}): void {
  const result = validatePersona(persona, options);
  if (!result.ok) throw new PersonaValidationError(persona.profile, result.issues);
}
