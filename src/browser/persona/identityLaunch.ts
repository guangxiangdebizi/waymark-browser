import { totalmem } from 'node:os';
import { join } from 'node:path';
import type { ConcreteEngine } from '../../core/options.js';
import { fromRoot } from '../../core/paths.js';
import { chromeLocale } from '../../core/chromeLocale.js';
import { layer } from '../../core/experiment.js';
import { chromeDeviceMemory, hostOsFamily, personaOsToFamily, type HostOsFamily } from '../../core/personaSpec.js';
import { systemVersion } from '../../core/systemVersion.js';
import { deviceSettingsOf, identitySettings } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import type { ReadEcho } from '../network/egress.js';
import { egressIdentityFor } from '../network/EgressHealthLedger.js';
import { exitsOf } from '../network/exits.js';
import { alignGeo, GEO_ECHO_URLS, GEO_PROBE_BUDGET_MS, probeEgressGeo, type EgressGeo, type GeoAlignment } from '../network/egressGeo.js';
import { bindPersonaToEngine, identityDir, profileCrossOsOptions, resolveIdentity, type EffectiveIdentity } from './IdentityResolver.js';
import { identityLedger } from './identityLedger.js';
import { withDeviceSettings, withDeviceShape } from './deviceSettings.js';
import type { HostGpu } from './deviceTemplates.js';
import { sameGeo, savePersona, savePersonaGeo, settlePersonaDevice, withLanguages, type DevicePersona, type PersonaGeo } from './PersonaCatalog.js';
import { newGeoSalt, placeGeo } from './personaCoords.js';
import { assertValidPersona, type PersonaValidationOptions } from './PersonaValidator.js';

export interface LaunchIdentityInput {
  config: AppConfig;
  profile: string;
  engine: ConcreteEngine;
  /** The engine's real Chromium version (process.versions.chrome, Browser.getVersion); none for Gecko engines. */
  engineChrome?: string;
  /** Reads an echo over the profile's own network path; without it the stored geo stays. */
  read?: ReadEcho;
  /** The region of the pool node the profile is routed through; asked late, because its launch may start the pool (#60). */
  poolRegion?: () => string | undefined;
  /** That node, by which a measured place is remembered (#179). */
  poolNode?: () => string | undefined;
  /** The card the engine renders with (Chromium engines); asked for a persona made since #144 only. */
  readGpu?: () => Promise<HostGpu | undefined>;
  /** This machine's time zone and languages (geo "host" and split egress). */
  host: PersonaGeo;
  budgetMs?: number;
  /** The persona the engine was started for (its window has that DPR): a profile without a stored one gets this one. */
  born?: DevicePersona;
  /** Override host platform (for tests simulating win32 / darwin / linux). */
  hostPlatform?: NodeJS.Platform;
  /** Explicit cross-OS persona override. */
  personaOs?: HostOsFamily;
  /** Permit cross-OS persona explicitly during pre-launch coherence validation. */
  allowCrossOs?: boolean;
}

export interface LaunchIdentity { identity: EffectiveIdentity; alignment: GeoAlignment; countries?: { domestic?: string; international?: string }; egress?: EgressGeo }

/**
 * A profile's identity at the start of its session, before its first document (issue #15, #97): resolves the persona
 * decision, validates pre-launch coherence (host OS, deviceMemory bucket, engine brand, screen/work-area, geo closure),
 * aligns geo to where traffic leaves, and binds to the engine's Chrome version.
 */
export async function launchIdentity(input: LaunchIdentityInput): Promise<LaunchIdentity> {
  const identity = resolveIdentity(input.config, input.profile, {
    birthChrome: input.engineChrome,
    born: input.born,
    hostPlatform: input.hostPlatform,
    personaOs: input.personaOs,
    allowCrossOs: input.allowCrossOs
  });
  identityLedger.noteVersion(input.profile, identity.mode === 'persona' ? identity.persona.chromeFullVersion : undefined, input.engineChrome);
  if (identity.mode === 'host') return { identity, alignment: 'host' };

  // Its folder can have come from a computer with another system.
  const ownSystem = Boolean(identity.persona.ownSystem) && personaOsToFamily(identity.persona.os) === hostOsFamily(input.hostPlatform);
  const { shown, kept } = await settleDevice(input, ownSystem ? await namingSystem(input, identity.persona) : identity.persona);
  identity.persona = shown;
  const validationOpts: PersonaValidationOptions = {
    engine: input.engine,
    hostPlatform: input.hostPlatform,
    allowCrossOs: input.allowCrossOs ?? profileCrossOsOptions(input.config, input.profile).allowCrossOs
  };
  // Pre-launch coherence gate (#97): reject invalid stored/hand-made personas before any probe or launch.
  assertValidPersona(identity.persona, validationOpts);

  const { geo: setting, languages } = identitySettings(input.config, input.profile);
  // auto probes even on a named pool node: the node name is a fallback, the measured exit decides (#60).
  const device = deviceSettingsOf(input.config, input.profile);
  const probes = setting === 'domestic' || setting === 'international' || setting === 'auto';
  const egress = (probes || device?.change.on === 'exit') && input.read && input.config.network?.checkEgress !== false
    ? await probeEgressGeo(input.read, input.budgetMs ?? GEO_PROBE_BUDGET_MS, exitsOf(input.config)?.places).catch(() => undefined)
    : undefined;
  exitsOf(input.config)?.note(input.profile, egress);
  const decided = alignGeo({ setting, poolRegion: input.poolRegion?.(), poolNode: input.poolNode?.(), egress: probes ? egress : undefined, host: input.host, current: identity.persona.geo, ownLine: ownLine(input) });
  let persona = identity.persona;
  // A place that stays keeps its point, which would move a little each time it was placed again; anything else is placed by this persona's salt.
  const geoSalt = persona.geoSalt ?? newGeoSalt(), placed = decided.geo === persona.geo || Boolean(decided.geo.coords) && sameGeo(persona.geo, decided.geo);
  const geo = placed ? decided.geo : placeGeo(decided.geo, geoSalt);
  if (!sameGeo(persona.geo, geo) || (['via', 'by', 'said'] as const).some(key => persona.geo[key] !== geo[key])) {
    const candidate = { ...persona, geo };
    assertValidPersona(candidate, validationOpts);
    const { updatedAt } = savePersonaGeo({ ...kept, geoSalt }, identityDir(input.config, input.profile), geo);
    persona = { ...candidate, geoSalt, updatedAt };
  }
  // persona.json keeps the place's own languages; the profile's `languages` only shape what is presented (#79).
  // persona.json keeps the device as drawn as well: what `device` sets is laid over it (#144).
  persona = withDeviceSettings(persona, device, device?.gpu ? await input.readGpu?.() : undefined);
  persona = bindPersonaToEngine({ ...persona, geo: presentedGeo(persona, languages) }, input.engineChrome, input.engine, ownSystem && !input.config.browser.headless);
  assertValidPersona(persona, validationOpts);
  return { identity: { ...identity, persona }, alignment: decided.alignment, ...(decided.countries ? { countries: decided.countries } : {}), ...(egress ? { egress } : {}) };
}

/** The persona with the version of this computer's system. It moves on with an update of the system, as in every browser. */
async function namingSystem({ config, profile, hostPlatform }: LaunchIdentityInput, persona: DevicePersona): Promise<DevicePersona> {
  const platformVersion = await systemVersion(hostPlatform);
  if (!platformVersion || platformVersion === persona.platformVersion) return persona;
  const next = { ...persona, platformVersion, updatedAt: new Date().toISOString() };
  savePersona(next, identityDir(config, profile));
  return next;
}

/** The persona with a card that agrees with this machine's (#144), and what is stored of it. Gecko engines tell none. */
async function settleDevice(input: LaunchIdentityInput, persona: DevicePersona): Promise<{ shown: DevicePersona; kept: DevicePersona }> {
  if (!input.readGpu) return { shown: persona, kept: persona };
  // Chrome reports the machine's own memory: there is no control for it, and it says little (2 to 32 GB, in powers of two).
  const own = persona.allowCrossOs ? persona : { ...persona, deviceMemory: chromeDeviceMemory(totalmem()) };
  if (!persona.gpu) return { shown: own, kept: own };
  const { browser } = input.config, device = deviceSettingsOf(input.config, input.profile);
  // A seed draws by itself alone, whatever the profiles beside it have.
  const beside = device?.seed ? undefined : browser.profilesRoot ? fromRoot(browser.profilesRoot) : join(fromRoot(browser.userDataDir), 'profiles');
  const settled = settlePersonaDevice(own, await input.readGpu(), beside, device?.gpu === 'random');
  // A card an account was given stays on its file: where the engine cannot show it (another machine, a session without
  // the card's driver), the machine's own stands in for as long as that is so.
  if (persona.gpu.basis === 'family' && settled.gpu?.basis === 'host') return { shown: settled, kept: own };
  if (settled !== own) savePersona(settled, identityDir(input.config, input.profile));
  return { shown: settled, kept: settled };
}

const ownLine = ({ config, profile }: Pick<LaunchIdentityInput, 'config' | 'profile'>) => !egressIdentityFor(config, profile, GEO_ECHO_URLS[0])?.viaProxy;

/** The place as sites see it, in the profile's own languages. A persona made since #513 has the locale that Chrome has there. */
export function presentedGeo(persona: DevicePersona, languages: readonly string[] | undefined): PersonaGeo {
  const geo = withLanguages(persona.geo, languages);
  return persona.toldAtStart && geo.source !== 'host' ? { ...geo, locale: chromeLocale(geo.locale) ?? geo.locale } : geo;
}

/** What the whole browser must be started with, since no DevTools session owns it or none is there in time; nothing where the machine's own stays. */
export interface AtStart { /** As `--accept-lang` takes them. */ languages?: string; /** The language of the browser itself. */ locale?: string; zone?: string; /** For a browser without a window, as `--screen-info` takes it. */ screen?: string; pointer?: 'mouse' | 'touch' }

export function atStart(config: AppConfig, persona: DevicePersona): AtStart {
  const { source, languages, locale, timezone } = presentedGeo(persona, identitySettings(config, persona.profile).languages);
  const device: AtStart = persona.toldAtStart ? {
    pointer: persona.maxTouchPoints ? 'touch' : 'mouse',
    ...(config.browser.headless && !persona.phone && !persona.byScript && layer('persona.screen') ? { screen: headlessScreen(persona.screen) } : {})
  } : {};
  if (source === 'host') return device;
  return {
    ...device,
    languages: languages.join(','),
    // Its texts can be read in a page (`validationMessage`). Where Chrome has none in this language, they are English and not the computer's.
    ...(persona.toldAtStart && layer('persona.locale') ? { locale: chromeLocale(locale) ?? 'en-US' } : {}),
    ...(persona.toldAtStart && layer('persona.timezone') ? { zone: timezone } : {})
  };
}

/**
 * The screen of a browser without a window, which has none of the computer's but one of 800 x 600 of its own. It is given
 * in points of the panel, and Chrome rounds up to what pages read: 2560 at 1.5 is 1707. It has no bar at its edge: while
 * Chrome takes a screenshot it says a screen without one, so a page would see the bar go and come back each time.
 */
function headlessScreen({ width, height, dpr }: DevicePersona['screen']): string {
  const points = (css: number) => Math.floor(css * dpr);
  return `{${points(width)}x${points(height)} devicePixelRatio=${dpr}}`;
}

/** The geo part of the next launch, decided by the same rule and written nowhere (the profiles listing, #79). */
export function previewPersona(input: Pick<LaunchIdentityInput, 'config' | 'profile' | 'host'> & { poolRegion?: string; poolNode?: string; stored: DevicePersona; egress?: EgressGeo }): DevicePersona {
  const { geo: setting, languages } = identitySettings(input.config, input.profile);
  const { geo } = alignGeo({ setting, poolRegion: input.poolRegion, poolNode: input.poolNode, egress: input.egress, host: input.host, current: input.stored.geo, ownLine: ownLine(input) });
  return { ...withDeviceShape(input.stored, deviceSettingsOf(input.config, input.profile)), geo: presentedGeo({ ...input.stored, geo }, languages) };
}
