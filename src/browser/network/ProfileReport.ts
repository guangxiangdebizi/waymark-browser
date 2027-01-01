import type { BrowserContext, Page } from 'playwright-core';
import { hostOsFamily, personaOsToFamily } from '../../core/personaSpec.js';
import type { ProfileOptions } from '../../core/options.js';
import { withDeviceShape } from '../persona/deviceSettings.js';
import { checkProfile, describeProfiles, deviceSettingsOf, identitySettings, profileDataDir, resolveEnginePolicy, routeFor } from '../../profiles.js';
import { host as computer } from '../../platform.js';
import type { AppConfig } from '../../types.js';
import { chromiumEcho } from '../ProbeEgress.js';
import { engineFreshness, engineRegistry } from '../engine/EngineProviderRegistry.js';
import { identityLedger, type IdentityApplication } from '../persona/identityLedger.js';
import { resolveIdentity, type EffectiveIdentity } from '../persona/IdentityResolver.js';
import { presentedGeo, previewPersona } from '../persona/identityLaunch.js';
import { isTimeZone, normalizeRegionCode, summarizePersona, type DevicePersona } from '../persona/PersonaCatalog.js';
import { validatePersona } from '../persona/PersonaValidator.js';
import { DNS_ECHO_HOST, dnsReport, probeDnsEgress, type DnsEgress } from './dnsEgress.js';
import { systemTun, type ReadEcho } from './egress.js';
import { echoReader, egressCountry, GEO_PROBE_URLS, measuredSide, nodeExit, observedRoute, probeEgressGeo, processHostGeo, samePlace, type EgressGeo, type EgressSide, type GeoAlignment } from './egressGeo.js';
import { exitsOf } from './exits.js';
import { sharedExits } from './sharedExits.js';

interface ProfileNetwork {
  counts(): Promise<Map<string, number>>;
  route(profile: string): string | undefined;
  /** The region of that node as the feed names it, for an exit that could not be measured (#60). */
  region?(profile: string): string | undefined;
  /** Whether the profile starts again with its new exit's identity as soon as it is idle (#60). */
  realigning?(profile: string): boolean;
  /** What to say where the profile's browser cannot save a sign-in (#143). */
  signInWarning?(profile: string): Promise<string | undefined> | undefined;
  /** The managed pool's sanitized status (issue #56): why its core is down, and resolver diagnostics (issue #51). */
  pool?(): unknown;
  sessionFetch(profile: string): typeof fetch | undefined;
  /**
   * The profile's browser context only when one is already running (#62): the listing is read only, so it never
   * launches a browser, writes a profile folder or keeps anything open to probe an egress.
   */
  openContext(profile: string): BrowserContext | undefined;
  /** External engine runtime status (issue #76): live running flag and open tab count without launching. */
  engineState?(profile: string): { running: boolean; openTabs: number } | undefined;
  /** The egress health ledger's view of a profile (issue #9). */
  health?(profile: string): unknown;
  /** The egress now leaves elsewhere than the persona says (issue #15): recorded in the ledger, aligned at the next launch. */
  geoDrift?(detail: { profile: string; persona: string; egress: string }): void;
  /** Reads an echo over the path of an idle profile, for one whose stored geo is from before its present settings (#79). */
  idleEcho?(profile: string): Promise<{ read: ReadEcho; done?(): Promise<void> } | undefined>;
  /** Edits of the settings file that wait for this profile's tabs to close or for a restart (#79). */
  pending?(profile: string): { changed: string[]; appliesWhen: string; next?: ProfileOptions } | undefined;
}

export async function countProfileTabs(pages: Iterable<[number, Page]>, profileOf: (id: number) => Promise<string>) {
  const counts = new Map<string, number>();
  for (const [id, page] of pages) if (!page.isClosed()) { const profile = await profileOf(id); counts.set(profile, (counts.get(profile) ?? 0) + 1); }
  return counts;
}

/** What the listing says about a profile's identity: what the appliers did in this run, not what is configured. */
function identityReport(config: AppConfig, name: string, identity: EffectiveIdentity, applied: IdentityApplication | undefined, tabs: number) {
  if (applied) {
    // Two or more Chromium majors behind the local stable Chrome (#99): sites see an old browser, and it misses fixes.
    const freshness = applied.engineChrome ? engineFreshness(applied.engineChrome) : 'unknown';
    return { mode: applied.mode, reason: applied.reason, engine: applied.engine, applied: true, lastAppliedAt: applied.appliedAt, ...(applied.engineChrome ? { engineChrome: applied.engineChrome } : {}), ...(freshness !== 'unknown' ? { engineFreshness: freshness } : {}) };
  }
  return { mode: identity.mode, reason: tabs > 0 ? 'not-applied' : 'not-launched', decision: identity.reason, engine: resolveEnginePolicy(config, name), applied: false };
}

/**
 * Whether the persona's geo matches where the profile's traffic leaves now (issue #15), with the place it was compared
 * with. A country setting is compared with the persona; `domestic` / `international` with that side of the egress just
 * probed; `auto` with the measured exit, then with what was measured through this pool node before, then with the node's
 * label, then with what the last launch found: the order a launch decides in. A mismatch, also of the time zone inside one country (#60), is a drift: the next launch
 * aligns it (the time zone never changes while the profile runs).
 */
function alignmentOf(setting: string, persona: DevicePersona | undefined, pool: { region?: string; node?: string }, egress: EgressGeo | undefined, applied?: IdentityApplication): { alignment: GeoAlignment; seen?: string } {
  if (!persona || setting === 'host') return { alignment: 'host' };
  const compare = (seen: string, match: GeoAlignment, side?: EgressSide | null) => {
    // Another service has another place for the address, and a launch would not follow it either.
    if (side && samePlace(side, persona.geo, pool.node)) return { alignment: match, seen: persona.geo.country };
    if (seen !== persona.geo.country || persona.geo.source === 'host') return { alignment: 'drift' as GeoAlignment, seen };
    const zone = side?.country === seen && isTimeZone(side.timezone) ? side.timezone : undefined;
    return zone && !sameZone(zone, persona.geo.timezone) ? { alignment: 'drift' as GeoAlignment, seen: `${seen} (${zone})` } : { alignment: match, seen };
  };
  if (setting === 'domestic' || setting === 'international') {
    const side = setting === 'domestic' ? egress?.domestic : egress?.international;
    return side?.country ? compare(side.country, 'explicit', side) : { alignment: applied?.geoAlignment ?? 'unverified' };
  }
  if (setting !== 'auto') return compare(setting, 'explicit');
  const seen = egressCountry(egress), node = normalizeRegionCode(pool.region), side = measuredSide(egress);
  if (side?.country && (!seen.split || node || pool.node)) return compare(side.country, 'aligned', side);
  if (pool.node && persona.geo.source === 'ip' && persona.geo.via === pool.node) return { alignment: 'aligned' };
  if (node) return compare(node, 'aligned');
  if (seen.split) return { alignment: 'ambiguous-split-egress' };
  if (applied?.geoAlignment) return { alignment: applied.geoAlignment };
  return { alignment: persona.geo.source === 'host' ? 'host' : 'unverified' };
}

const sameZone = (a: string, b: string) => {
  const canonical = (zone: string) => { try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone; } catch { return zone; } };
  return a === b || canonical(a) === canonical(b);
};

/** The country an explicit geo setting selects (`US`, `jp`), or undefined for host / auto / domestic / international. */
function explicitCountry(setting: string): string | undefined {
  return ['host', 'auto', 'domestic', 'international'].includes(setting) ? undefined : normalizeRegionCode(setting);
}

const REALIGN_HINT = 'It starts again with the new exit\'s time zone and languages at its next navigation, once nothing in it is in use.';
const driftHint = (name: string) => `The running browser keeps its identity and its sign-ins. When its work is done, park it (waymark profiles --park ${name}) so that its next use starts with the new exit's time zone and languages, or move its route back.`;
type SeenEgress = EgressGeo & { dns?: DnsEgress };
const geoSummary = ({ geo }: DevicePersona) => ({ country: geo.country, timezone: geo.timezone, locale: geo.locale });

export class ProfileReport {
  private readonly egressCache = new Map<string, { expires: number; route?: string; result: Promise<SeenEgress | undefined> }>();
  private tunCache?: { expires: number; result: Promise<string[]> };
  private readonly drifts = new Map<string, string>();
  /** Profiles whose route or identity settings changed since they last started: their stored geo is from before. */
  private readonly changed = new Set<string>();

  constructor(private readonly config: AppConfig, private readonly port: ProfileNetwork) {}

  invalidate(name: string) {
    this.egressCache.delete(name);
    this.drifts.delete(name);
    this.changed.add(name);
    identityLedger.forget(name);
  }

  /** The running browser stays, its route does not (#60): the exit is measured again, what was applied is still known. */
  routeChanged(name: string) {
    this.egressCache.delete(name);
    this.drifts.delete(name);
  }

  /** Every profile, read only: nothing here writes persona.json or persona-mode.json (issue #15). */
  async list(only?: string) {
    if (only !== undefined) checkProfile(this.config, only);
    engineRegistry.cachedReport(this.config.browser?.executablePath);
    const counts = await this.port.counts();
    const list = describeProfiles(this.config, name => profileDataDir(this.config, name)).filter(item => !only || item.name === only);
    const inspect = async (item: (typeof list)[number]) => {
      const route = this.port.route(item.name), region = this.port.region?.(item.name);
      const eligibleForTun = GEO_PROBE_URLS.some(url => routeFor(this.config, item.name, url).server.kind === 'direct');
      if (eligibleForTun && (!this.tunCache || this.tunCache.expires <= computer.uptimeMs())) this.tunCache = { expires: computer.uptimeMs() + 30000, result: systemTun() };
      const tabs = counts.get(item.name) ?? 0;
      const externalState = this.port.engineState?.(item.name);
      const running = Boolean(externalState?.running || this.port.openContext(item.name) || tabs > 0);
      const openTabs = externalState?.running ? Math.max(externalState.openTabs, tabs) : tabs;
      const applied = identityLedger.latest(item.name);
      const versionJump = identityLedger.versionJump(item.name);
      const identity = resolveIdentity(this.config, item.name, { persist: false, engineChrome: applied?.engineChrome });
      const persona = identity.mode === 'persona' ? identity.persona : undefined;
      const { geo: geoSetting, languages } = identitySettings(this.config, item.name);
      const live = running || Boolean(applied);
      const ask = !live && persona && ['auto', 'domestic', 'international'].includes(geoSetting) && (this.changed.has(item.name) || persona.geo.source === 'node');
      const [geo, tun] = await Promise.all([this.config.network?.checkEgress ? this.egressOf(item.name, route, Boolean(ask)) : undefined, eligibleForTun ? this.tunCache?.result : undefined]);
      const upcoming = persona && previewPersona({ config: this.config, profile: item.name, poolRegion: region, poolNode: route, host: processHostGeo(), stored: persona, egress: geo });
      const shown = persona && upcoming && (live ? { ...withDeviceShape(persona, deviceSettingsOf(this.config, item.name)), geo: presentedGeo(persona, languages) } : upcoming);
      const waiting = this.port.pending?.(item.name), signInWarning = await this.port.signInWarning?.(item.name);
      const { alignment: geoAlignment, seen } = alignmentOf(geoSetting, ask && geo ? upcoming : persona, { region, node: route }, geo, applied);
      if (geoAlignment === 'drift' && persona && seen) this.noteDrift(item.name, persona.geo.country === seen.slice(0, 2) ? `${persona.geo.country} (${persona.geo.timezone})` : persona.geo.country, seen);
      // Issue #53: an explicit selection stays `explicit`; what the probe saw is reported next to it, never acted on.
      const configured = geo ? explicitCountry(geoSetting) : undefined;
      const egress = geo ? { domestic: geo.domestic?.ip ?? null, international: geo.international?.ip ?? null, mismatch: geo.mismatch, ...(geo.dualStack ? { dualStack: true } : {}), observedAt: geo.observedAt, countries: { domestic: geo.domestic?.country ?? null, international: geo.international?.country ?? null }, ...(geo.dns ? { dns: geo.dns } : {}) } : undefined;
      return {
        ...(this.config.profiles?.[item.name]?.browserMode ? { browserMode: this.config.profiles[item.name].browserMode } : {}),
        ...item, tabs, running, openTabs, ...(route ? { poolNode: route } : {}), ...(item.proxy.startsWith('pool:') && this.port.pool ? { pool: this.port.pool() } : {}),
        ...(egress ? { egress } : {}), ...(tun && tun.length ? { systemTun: tun } : {}),
        identity: { ...identityReport(this.config, item.name, identity, applied, tabs), ...(versionJump ? { versionJump } : {}) }, geoAlignment,
        ...(live && geoAlignment === 'drift' ? { driftAction: this.port.realigning?.(item.name) ? REALIGN_HINT : driftHint(item.name) } : {}),
        ...(signInWarning ? { signInWarning } : {}),
        ...(configured ? { observedRoute: observedRoute(configured, geo) } : {}),
        ...(route ? { nodeExit: nodeExit(route, normalizeRegionCode(region), geo, persona?.geo) } : {}),
        ...(waiting ? { settingsPending: this.pendingReport(item.name, waiting, persona, region, route) } : {}),
        ...(live && shown && upcoming && upcoming.geo.timezone !== shown.geo.timezone ? { nextGeo: geoSummary(upcoming) } : {}),
        ...(persona && shown ? { persona: summarizePersona(shown), personaValid: validatePersona(shown).ok, ...(personaOsToFamily(persona.os) !== hostOsFamily() ? { crossOsWarning: true } : {}) } : {}),
        ...(applied?.device ? { device: applied.device } : {}),
        ...(this.port.health ? { health: await this.port.health(item.name) } : {})
      };
    };
    const results: Array<Awaited<ReturnType<typeof inspect>>> = [];
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => {
      for (;;) { const at = index++; if (at >= list.length) return; results[at] = await inspect(list[at]); }
    }));
    // Last, when the addresses just measured are in the book.
    const book = exitsOf(this.config), shared = book && sharedExits(this.config, book);
    return results.map(item => ({ ...item, ...(shared?.has(item.name) ? { sharedExit: shared.get(item.name) } : {}) }));
  }

  /** What waits in the settings file, and the time zone and locale the profile gets with it. */
  private pendingReport(name: string, waiting: NonNullable<ReturnType<NonNullable<ProfileNetwork['pending']>>>, stored: DevicePersona | undefined, poolRegion?: string, poolNode?: string) {
    const { next, ...pending } = waiting;
    if (!next || !stored || !this.config.profiles?.[name]) return pending;
    const config = { ...this.config, profiles: { ...this.config.profiles, [name]: next } };
    return { ...pending, nextGeo: geoSummary(previewPersona({ config, profile: name, poolRegion, poolNode, host: processHostGeo(), stored })) };
  }

  private noteDrift(profile: string, persona: string, egress: string): void {
    const key = `${persona}->${egress}`;
    if (this.drifts.get(profile) === key) return;
    this.drifts.set(profile, key);
    this.port.geoDrift?.({ profile, persona, egress });
  }

  /**
   * Undefined when nothing of the profile runs to ask through: an idle profile is reported, not launched (#62). One whose
   * settings changed (`ask`) is asked about from this process, over the same proxy, without starting its browser (#79).
   */
  private egressOf(profile: string, route: string | undefined, ask: boolean): Promise<SeenEgress | undefined> | undefined {
    // Its port in the pool is closed. Nothing would come back, and whoever asks for the port of a profile at rest wakes it.
    if (route === 'REJECT') return undefined;
    const existing = this.egressCache.get(profile);
    if (existing && existing.route === route && existing.expires > computer.uptimeMs()) return existing.result;
    const fetchFn = this.port.sessionFetch(profile);
    const context = fetchFn ? undefined : this.port.openContext(profile);
    if (!fetchFn && !context && !(ask && this.port.idleEcho)) return undefined;
    const result = fetchFn || context
      ? this.liveEgress(profile, async url => fetchFn ? await echoReader(fetchFn, 5000)(url) : await chromiumEcho(context!, url))
      : this.idleEgress(profile);
    void result.then(seen => exitsOf(this.config)?.note(profile, seen), () => undefined);
    this.egressCache.set(profile, { expires: computer.uptimeMs() + 600000, route, result });
    return result;
  }

  /** A browser that runs is also asked who looks up names for it, when its traffic takes a proxy (#60). */
  private async liveEgress(profile: string, read: ReadEcho): Promise<SeenEgress> {
    const proxied = this.config.network?.checkDns !== false && ['proxy', 'pool'].includes(routeFor(this.config, profile, `http://${DNS_ECHO_HOST}/`).server.kind);
    const [geo, seen] = await Promise.all([probeEgressGeo(read, 6000, exitsOf(this.config)?.places), proxied ? probeDnsEgress(read) : undefined]);
    return seen ? { ...geo, dns: dnsReport(seen, [geo.international?.country, geo.domestic?.country]) } : geo;
  }

  private async idleEgress(profile: string): Promise<EgressGeo | undefined> {
    const path = await this.port.idleEcho!(profile).catch(() => undefined);
    if (!path) return undefined;
    try { return await probeEgressGeo(path.read, 4500, exitsOf(this.config)?.places); }
    finally { await path.done?.(); }
  }
}
