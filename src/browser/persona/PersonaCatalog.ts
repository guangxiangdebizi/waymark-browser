import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { seededDraws } from '../../core/profileHabits.js';
import { COOKIE_SNAPSHOTS } from '../../core/secrets/artifacts.js';
import { acceptLanguageOf, GEO_REGION_CODES, REGION_GEO_TABLE } from '../../core/geoRegions.js';
import {
  hardwareSignature,
  hostOsFamily,
  personaOsToFamily,
  type HostOsFamily,
  type PersonaArch,
  type PersonaOsName,
  type PersonaPlatform
} from '../../core/personaSpec.js';
import { pickDevice, templatesForOs, type HostGpu, type PersonaGpu } from './deviceTemplates.js';
import { chromeBrandLists, isChromeFullVersion } from './engineUa.js';
import type { PhoneLayout } from '../../core/phoneLayout.js';
import { migrateLegacyPersona } from './legacyPersona.js';

export interface PersonaGeo {
  country: string;
  region: string;
  timezone: string;
  locale: string;
  languages: string[];
  acceptLanguage: string;
  /** default: never aligned; ip: an egress echo; node: a pool node region or an explicit country; host: this machine's own. */
  source: 'default' | 'ip' | 'node' | 'host';
  /** Where navigator.geolocation says the persona is (personaCoords.ts, #80). */
  coords?: { latitude: number; longitude: number; accuracy: number };
  /** The pool node this place was measured through: it stays known when a later measurement fails (#179). */
  via?: string;
  /** Which service named the time zone, and the country Cloudflare had for the path then: they tell a move from two services that disagree (egressGeo.ts, #334). */
  by?: string;
  said?: string;
}

/** An exit address that can be compared with a later one and says nothing by itself: a word for each family, `<salt>-<hash>` (exits.ts). */
export interface ExitMark { v4?: string; v6?: string }

export interface DevicePersona {
  version: 1;
  profile: string;
  generation: number;
  seed: number;
  visitorId: string;
  templateId: string;
  os: PersonaOsName;
  platform: PersonaPlatform;
  platformVersion: string;
  architecture: PersonaArch;
  chromeMajor: string;
  chromeFullVersion: string;
  userAgent: string;
  brands: Array<{ brand: string; version: string }>;
  fullVersionList: Array<{ brand: string; version: string }>;
  hardwareConcurrency: number;
  deviceMemory: number;
  maxTouchPoints: number;
  screen: {
    width: number;
    height: number;
    availWidth: number;
    availHeight: number;
    dpr: number;
    colorDepth: number;
    hdr: boolean;
    colorGamut: 'srgb' | 'p3';
  };
  webgl: {
    vendor: string;
    renderer: string;
    unmaskedVendor: string;
    unmaskedRenderer: string;
    maxTextureSize: number;
    maxViewportDims: [number, number];
  };
  audio: { sampleRate: number; maxChannelCount: number; noiseSeed: number };
  canvasNoiseSeed: number;
  rectsNoiseSeed: number;
  fonts: string[];
  mediaDevices: { audioinput: number; videoinput: number; audiooutput: number };
  geo: PersonaGeo;
  /** Random, made once: places this persona's point near its city (#80). */
  geoSalt?: string;
  /** Explicit cross-OS test flag (#97); omitted or false on same-OS production personas. */
  allowCrossOs?: boolean;
  /** Normalized 6-tuple hardware signature hash used for sampling without replacement (#97). */
  hardwareSignature?: string;
  /** Where the card comes from (#144); absent on personas made before, which keep the card their sites know. */
  gpu?: PersonaGpu;
  /** With `device.change`: when sites first saw this device, and the exit it left through. Up to 0.38 `ip` was its address; it is compared once more and never written again (#342). */
  presentedAt?: string;
  exit?: { route?: string; seen?: ExitMark; ip?: string };
  /** `device.memory` is set, so navigator.deviceMemory is presented (never stored). */
  memoryIsSet?: boolean;
  /** The profile is this phone (#181): its whole device is the phone's (never stored). */
  phone?: PhoneLayout;
  /** `device.apply: "script"` (never stored). */
  byScript?: boolean;
  /** Made since #316 for the system it runs on: it names the version of that system the computer has. One made before keeps the version its sites know. */
  ownSystem?: boolean;
  /** Edge, on a persona made since #144, and a window of Chrome on one with `ownSystem`: the engine's own User-Agent and client hints are presented (never stored). */
  engineOwnsUa?: boolean;
  /** The browser window itself has the persona's DPR, so it is not emulated (never stored). */
  windowHasDpr?: boolean;
  /** The browser was started with the persona's languages, so no target overrides them (never stored). */
  browserHasLanguages?: boolean;
  /** Made since #513: its browser is told the time zone, the language and, without a window, the screen before it runs, and its locale is one that Chrome comes in. One made before keeps the locale its sites know. */
  toldAtStart?: boolean;
  /** What the running browser was seen to say by itself, as the persona has it (never stored). */
  saysItself?: ReadonlyArray<'zone' | 'locale' | 'screen'>;
  /** Optional noise mode override; real same-OS Chrome/Edge defaults to off. */
  noiseMode?: 'off' | 'compat';
  /** What a patched kernel does natively (#99): the JS shims that overlap these stay out (never stored). */
  kernelOwns?: readonly string[];
  createdAt: string;
  updatedAt: string;
}

export interface PersonaBuildOptions {
  region?: string;
  chromeVersion?: string;
  forceSeed?: string;
  forceNewSeed?: string;
  hostPlatform?: NodeJS.Platform;
  hostRelease?: string;
  personaOs?: HostOsFamily;
  allowCrossOs?: boolean;
  profilesRoot?: string;
  /** A persona already drawn for this profile, stored as it is but for the Chrome version. */
  born?: DevicePersona;
  /** `device.seed`: draw by it alone, whatever other profiles have. */
  seeded?: string;
  /** The card the engine renders with (#144); without it the persona's card stays unsettled until a launch tells. */
  hostGpu?: HostGpu;
}

export function hashSeed(text: string): number {
  const digest = createHash('sha256').update(text).digest();
  return digest.readUInt32LE(0) || 1;
}

export function normalizeRegionCode(input?: string): string | undefined {
  if (!input) return undefined;
  const text = input.trim().toUpperCase();
  if (REGION_GEO_TABLE[text]) return text;
  const aliases: Array<[RegExp, string]> = [
    [/\bUS\b|USA|UNITED STATES|LOS ANGELES|SAN JOSE|SILICON VALLEY|美国/i, 'US'],
    [/\bJP\b|JAPAN|TOKYO|OSAKA|日本|东京|大阪/i, 'JP'],
    [/\bSG\b|SINGAPORE|新加坡|狮城/i, 'SG'],
    [/\bHK\b|HONG KONG|香港/i, 'HK'],
    [/\bTW\b|TAIWAN|TAIPEI|台湾|台北/i, 'TW'],
    [/\bGB\b|\bUK\b|UNITED KINGDOM|LONDON|英国|伦敦/i, 'GB'],
    [/\bDE\b|GERMANY|FRANKFURT|BERLIN|德国|法兰克福/i, 'DE'],
    [/\bKR\b|KOREA|SEOUL|韩国|首尔/i, 'KR'],
    [/\bMO\b|MACAU|MACAO|澳门/i, 'MO'],
    [/\bCN\b|CHINA|SHANGHAI|BEIJING|SHENZHEN|GUANGZHOU|中国|上海|北京|广州|深圳/i, 'CN'],
    [/\bCA\b|CANADA|TORONTO|VANCOUVER|加拿大/i, 'CA'],
    [/\bAU\b|AUSTRALIA|SYDNEY|澳大利亚/i, 'AU'],
    [/\bFR\b|FRANCE|PARIS|法国|巴黎/i, 'FR']
  ];
  return aliases.find(([re]) => re.test(input))?.[1];
}

const regionNames = new Map<string, Map<string, string>>();
/**
 * The country a place text of an IP echo names, by the names Unicode CLDR gives countries: the first word of a Chinese
 * one ("俄罗斯 莫斯科", #80), the whole of an English one ("South Korea", #60).
 */
export function regionByName(place: string, language: 'zh-Hans' | 'en' = 'zh-Hans'): string | undefined {
  let known = regionNames.get(language);
  if (!known) {
    const styles = (['long', 'short'] as const).map(style => new Intl.DisplayNames(language, { type: 'region', style, fallback: 'none' }));
    regionNames.set(language, known = new Map(styles.flatMap(names => GEO_REGION_CODES.flatMap(code => { const name = names.of(code); return name ? [[name.toLowerCase(), code] as const] : []; }))));
  }
  const text = place.trim().toLowerCase();
  return known.get(language === 'en' ? text : text.split(/\s+/)[0]);
}

/** The country a free text speaks of, such as the label of a proxy node: "US美国 03", "巴西 2", "Frankfurt-1". The longest name counts, as "印度" is in "印度尼西亚". */
export function regionInText(text: string): string | undefined {
  const code = normalizeRegionCode(text);
  if (code) return code;
  regionByName('');
  const lower = text.toLowerCase(), found = [...regionNames.get('zh-Hans')!.keys()].filter(name => name.length > 1 && lower.includes(name)).sort((a, b) => b.length - a.length)[0];
  if (found) return regionNames.get('zh-Hans')!.get(found);
  regionByName('', 'en');
  const words = ` ${lower.replace(/[^a-z]+/g, ' ')} `, english = [...regionNames.get('en')!.keys()].filter(name => name.length > 3 && words.includes(` ${name} `)).sort((a, b) => b.length - a.length)[0];
  return english && regionNames.get('en')!.get(english);
}

export function geoForRegion(region?: string, source: PersonaGeo['source'] = 'default'): PersonaGeo {
  const code = normalizeRegionCode(region) ?? 'CN';
  const entry = REGION_GEO_TABLE[code] ?? REGION_GEO_TABLE.CN;
  return { ...entry, languages: [...entry.languages], source };
}

/** Whether `zone` is an IANA time zone this runtime knows. */
export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone.includes('/')) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

/**
 * The geo of an egress country (issue #15). The echo's IANA time zone wins over the table's (Los Angeles and New York
 * are both US); a code that is no ISO country (XK) keeps its echoed time zone with the en-US language set.
 */
export function geoForCountry(country: string, timezone: string | undefined, source: PersonaGeo['source'], city?: { latitude: number; longitude: number }): PersonaGeo | undefined {
  const code = country.trim().toUpperCase();
  const entry = REGION_GEO_TABLE[code];
  const zone = isTimeZone(timezone) ? timezone : undefined;
  const coords = city ? { coords: { ...city, accuracy: 0 } } : {};
  if (entry) return { ...entry, languages: [...entry.languages], ...(zone ? { timezone: zone } : {}), source, ...coords };
  if (!/^[A-Z]{2}$/.test(code) || !zone) return undefined;
  const us = REGION_GEO_TABLE.US;
  return { ...us, languages: [...us.languages], country: code, region: code, timezone: zone, source, ...coords };
}

/**
 * `geo` as a profile with its own `languages` presents it (#79): the place and its time zone stay, the locale and both
 * language lists are the chosen ones. This machine's geo then counts as the persona's own, so engines apply the list.
 */
export function withLanguages(geo: PersonaGeo, languages: readonly string[] | undefined): PersonaGeo {
  if (!languages?.length) return geo;
  return { ...geo, locale: languages[0], languages: [...languages], acceptLanguage: acceptLanguageOf(languages), source: geo.source === 'host' ? 'default' : geo.source };
}

/** Whether two geos present the same place and languages. */
export function sameGeo(a: PersonaGeo, b: PersonaGeo): boolean {
  return a.country === b.country && a.timezone === b.timezone && a.locale === b.locale && a.source === b.source && a.acceptLanguage === b.acceptLanguage
    && a.coords?.latitude === b.coords?.latitude && a.coords?.longitude === b.coords?.longitude;
}

function inferProfilesRoot(profile: string, dir: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  return basename(dir) === profile ? dirname(dir) : undefined;
}

function buildPersona(profile: string, generation: number, options: PersonaBuildOptions & { excludeSelf?: boolean } = {}): DevicePersona {
  const seed = hashSeed(`${profile}:gen:${generation}:${options.seeded ?? options.forceSeed ?? options.forceNewSeed ?? ''}`);
  const rand = seededDraws(seed);
  const hostFamily = hostOsFamily(options.hostPlatform);
  const targetFamily = options.personaOs ?? hostFamily;
  const isCrossOs = targetFamily !== hostFamily;
  const templates = templatesForOs(targetFamily, hostFamily, options.hostPlatform, options.hostRelease);
  const { template, screen, cpu, mem, sig, gpu } = pickDevice({
    templates, rand, profilesRoot: options.seeded ? undefined : options.profilesRoot, excludeProfile: options.excludeSelf === false ? undefined : profile,
    hostGpu: isCrossOs ? undefined : options.hostGpu
  });
  const fullVer = options.chromeVersion && /^\d+\.\d+\.\d+\.\d+$/.test(options.chromeVersion) ? options.chromeVersion : '144.0.7559.109';
  const major = fullVer.split('.')[0];
  const now = new Date().toISOString();
  const geo = options.region ? geoForRegion(options.region, 'node') : geoForRegion('CN', 'default');
  const visitorId = createHash('sha256').update(`${seed}|${template.id}|${screen.width}x${screen.height}|${cpu}|${mem}`).digest('hex').slice(0, 32);
  const extraFonts = template.fonts.filter((_, idx) => idx < 10 || rand() > 0.25);
  return {
    version: 1, profile, generation, seed, visitorId, templateId: template.id,
    os: template.os, platform: template.platform, platformVersion: template.platformVersion, architecture: template.architecture,
    chromeMajor: major, chromeFullVersion: fullVer,
    userAgent: `Mozilla/5.0 (${template.uaOsToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${fullVer} Safari/537.36`,
    ...chromeBrandLists(fullVer),
    hardwareConcurrency: cpu, deviceMemory: mem, maxTouchPoints: 0,
    screen: {
      width: screen.width, height: screen.height, availWidth: screen.width, availHeight: screen.height - screen.taskBar,
      dpr: screen.dpr, colorDepth: 24, hdr: screen.hdr, colorGamut: screen.colorGamut
    },
    webgl: { ...template.webgl, maxViewportDims: [...template.webgl.maxViewportDims] },
    audio: { sampleRate: template.sampleRate, maxChannelCount: 2, noiseSeed: (seed ^ 0x9e3779b9) >>> 0 },
    canvasNoiseSeed: (seed ^ 0x85ebca6b) >>> 0,
    rectsNoiseSeed: (seed ^ 0xc2b2ae35) >>> 0,
    fonts: [...new Set(extraFonts)],
    mediaDevices: { audioinput: 1 + Math.floor(rand() * 2), videoinput: rand() > 0.15 ? 1 : 0, audiooutput: 1 + Math.floor(rand() * 2) },
    geo,
    ...(options.seeded ? { geoSalt: createHash('sha256').update(`${seed}|place`).digest('hex').slice(0, 16) } : {}),
    hardwareSignature: sig,
    ...(isCrossOs ? {} : { gpu, ownSystem: true }), toldAtStart: true,
    ...(isCrossOs ? { allowCrossOs: options.allowCrossOs ?? true } : options.allowCrossOs ? { allowCrossOs: true } : {}),
    createdAt: now, updatedAt: now
  };
}

/**
 * The persona's device once the engine has told its card (#144): that card, which needs no script (#213), or with
 * `random` a different one of its architecture, drawn once. A persona never presented yet gets cores that go with it;
 * its screen stays (the window already has that DPR). One whose machine has another card now (a new card, a moved
 * folder) gets that and keeps the rest. A persona from before #213 was given a card instead: it stays while its
 * architecture is this machine's, and otherwise one is drawn as then, from the same seed, so the card of before is back
 * with the machine or the driver it came from. One from before #144 stays always. Returns the same object when nothing changes.
 */
export function settlePersonaDevice(persona: DevicePersona, hostGpu: HostGpu | undefined, profilesRoot?: string, random = false): DevicePersona {
  const current = persona.gpu;
  if (!current || (!hostGpu && current.basis !== 'unsettled')) return persona;
  if (!hostGpu) return { ...persona, gpu: { basis: 'host', ...(random ? {} : { own: true }) }, webgl: { ...persona.webgl, unmaskedVendor: '', unmaskedRenderer: '' } };
  const same = current.basis === 'host' && persona.webgl.unmaskedRenderer === hostGpu.renderer;
  if (same && !random || current.basis === 'family' && current.vendor === hostGpu.family?.vendor && current.architecture === hostGpu.family?.architecture) return persona;
  const templates = templatesForOs(personaOsToFamily(persona.os), personaOsToFamily(persona.os)), fresh = current.basis === 'unsettled', given = !fresh && !current.own;
  // What was drawn before #213 was not compared by the machine's own memory, and has to come out the same.
  const has = { screen: persona.screen, ...(given && !random ? {} : { deviceMemory: persona.deviceMemory }), notCores: current.notCores };
  const device = pickDevice({ templates, hostGpu, another: random || given, profilesRoot, excludeProfile: persona.profile, rand: seededDraws(persona.seed), has });
  if (same && device.gpu.basis === 'host') return persona;
  const { template } = device;
  const next: DevicePersona = {
    ...persona, templateId: template.id, webgl: { ...persona.webgl, unmaskedVendor: template.webgl.unmaskedVendor, unmaskedRenderer: template.webgl.unmaskedRenderer }, gpu: device.gpu,
    ...(fresh ? { hardwareConcurrency: device.cpu } : {})
  };
  return { ...next, hardwareSignature: hardwareSignature(next), updatedAt: new Date().toISOString() };
}

export function savePersona({ exit, ...persona }: DevicePersona, dir: string): void {
  const { ip: _ip, ...kept } = exit ?? {};
  mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(personaFile(dir), JSON.stringify({ ...persona, ...(exit ? { exit: kept } : {}) }, null, 2));
}

export function personaFile(dir: string): string { return join(dir, 'persona.json'); }

function readPersona(profile: string, dir: string): DevicePersona | undefined {
  try {
    const parsed = JSON.parse(readFileSync(personaFile(dir), 'utf8')) as DevicePersona;
    if (parsed?.version === 1 && parsed.profile === profile && parsed.visitorId) return parsed;
  } catch { /* missing or corrupt: a new one is made on launch */ }
  return undefined;
}

/** The profile's persona as stored, or the one its first launch will store; writes nothing (the profiles listing). */
export function peekPersona(profile: string, dir: string, options: PersonaBuildOptions = {}): DevicePersona {
  const stored = readPersona(profile, dir);
  return stored ? migrateLegacyPersona(stored, options.hostPlatform) : buildPersona(profile, 1, { ...options, profilesRoot: inferProfilesRoot(profile, dir, options.profilesRoot) });
}

/** Store a launch-time geo alignment (issue #15); the device part of the persona is untouched. */
export function savePersonaGeo(persona: DevicePersona, dir: string, geo: PersonaGeo): DevicePersona {
  const updated: DevicePersona = { ...persona, geo: { ...geo, languages: [...geo.languages] }, updatedAt: new Date().toISOString() };
  savePersona(updated, dir);
  return updated;
}

export function loadOrCreatePersona(profile: string, dir: string, options: PersonaBuildOptions = {}): DevicePersona {
  mkdirSync(dir, { recursive: true });
  const file = personaFile(dir);
  const stored = options.forceNewSeed ? undefined : readPersona(profile, dir);
  if (stored) {
    const current = migrateLegacyPersona(stored, options.hostPlatform);
    if (current !== stored) savePersona(current, dir);
    return current;
  }
  const persona = options.born ? withBirthVersion(options.born, options.chromeVersion) : buildPersona(profile, 1, { ...options, profilesRoot: inferProfilesRoot(profile, dir, options.profilesRoot) });
  savePersona(persona, dir);
  return persona;
}

function withBirthVersion(persona: DevicePersona, version: string | undefined): DevicePersona {
  if (!isChromeFullVersion(version)) return persona;
  return { ...persona, chromeMajor: version.split('.')[0], chromeFullVersion: version, userAgent: persona.userAgent.replace(/\bChrome\/[\d.]+/, `Chrome/${version}`), ...chromeBrandLists(version) };
}

export function alignPersonaGeo(persona: DevicePersona, dir: string, hint: { region?: string; country?: string; source?: PersonaGeo['source'] }): DevicePersona {
  const code = normalizeRegionCode(hint.country ?? hint.region);
  if (!code) return persona;
  const nextGeo = geoForRegion(code, hint.source ?? (hint.country ? 'ip' : 'node'));
  return sameGeo(persona.geo, nextGeo) ? persona : savePersonaGeo(persona, dir, nextGeo);
}

export function retireProfilePersona(profile: string, dir: string, options: PersonaBuildOptions = {}): DevicePersona {
  mkdirSync(dir, { recursive: true });
  const file = personaFile(dir);
  let generation = 1;
  if (existsSync(file)) {
    try {
      const current = JSON.parse(readFileSync(file, 'utf8')) as Partial<DevicePersona>;
      generation = (Number(current.generation) || 1) + 1;
    } catch { generation = 2; }
  }
  const persona = buildPersona(profile, generation, {
    ...options,
    forceSeed: `${generation}-${Date.now()}`,
    profilesRoot: inferProfilesRoot(profile, dir, options.profilesRoot),
    excludeSelf: false
  });
  atomicWriteFileSync(file, JSON.stringify(persona, null, 2));
  for (const file of COOKIE_SNAPSHOTS) rmSync(join(dir, file), { force: true });
  return persona;
}

/** How often a next device is drawn again when it would look like the last one; where the settings leave one look only, it stays. */
const REDRAWS = 12;

/**
 * The next device of the same profile: another draw, one generation on, in the same place (#144). `differs`: whether a
 * site could tell it from the last one, which it is to be (#213: the card is the same one, so the rest has to change).
 */
export function redrawPersona(persona: DevicePersona, dir: string, { differs, ...options }: Pick<PersonaBuildOptions, 'seeded' | 'profilesRoot' | 'personaOs' | 'allowCrossOs'> & { differs?: (next: DevicePersona) => boolean } = {}): DevicePersona {
  const generation = persona.generation + 1, now = Date.now();
  const draw = (again: string) => buildPersona(persona.profile, generation, { ...options, ...(options.seeded ? { seeded: options.seeded + again } : {}), forceSeed: `${generation}-${now}${again}`, chromeVersion: persona.chromeFullVersion });
  let drawn = draw('');
  for (let n = 1; differs && n <= REDRAWS && !differs(drawn); n++) drawn = draw(`:${n}`);
  // The settings leave no other screen, so the cores will differ: those are drawn when the engine has told its card.
  if (drawn.gpu && differs && !differs(drawn)) drawn = { ...drawn, gpu: { ...drawn.gpu, notCores: persona.hardwareConcurrency } };
  const { coords: _coords, ...place } = persona.geo;
  const next: DevicePersona = { ...drawn, geo: { ...place, languages: [...place.languages] } };
  savePersona(next, dir);
  for (const file of COOKIE_SNAPSHOTS) rmSync(join(dir, file), { force: true });
  return next;
}

export function summarizePersona(persona: DevicePersona) {
  return {
    visitorId: persona.visitorId,
    hardwareSignature: persona.hardwareSignature ?? hardwareSignature(persona),
    generation: persona.generation,
    templateId: persona.templateId,
    os: persona.os,
    ...(persona.phone ? { phone: persona.phone.model } : {}),
    gpu: persona.webgl.unmaskedRenderer,
    gpuBasis: persona.gpu?.basis ?? 'kept',
    screen: `${persona.screen.width}x${persona.screen.height}@${persona.screen.dpr}`,
    cores: persona.hardwareConcurrency,
    memoryGb: persona.deviceMemory,
    timezone: persona.geo.timezone,
    locale: persona.geo.locale,
    geoSource: persona.geo.source
  };
}
