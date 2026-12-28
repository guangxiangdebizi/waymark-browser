import { isIP } from 'node:net';
import type { GeoSetting } from '../../core/options.js';
import { geoForCountry, geoForRegion, isTimeZone, normalizeRegionCode, regionByName, sameGeo, type PersonaGeo } from '../persona/PersonaCatalog.js';
import { egressUrls, type ReadEcho } from './egress.js';
import { networkOf } from './ipNetwork.js';
import { readLimited } from './mihomo.js';

/**
 * Issue #15: where a profile's traffic actually leaves, as a country and an IANA time zone per side, read over the
 * profile's own network path, and the rule that turns it into the Persona's geo.
 *
 * The domestic side is the ipip.net echo (its text names the place: "来自于：中国 上海 …"). The international side asks
 * the services below in order until one answers with an IP and a country.
 */
export const DOMESTIC_ECHO_URL = egressUrls[0];
export const GEO_ECHO_URLS = ['https://ipinfo.io/json', 'https://get.geojs.io/v1/ip/geo.json', 'https://ipapi.co/json/'] as const;
/** Cloudflare says address and country to everybody and as often as asked. ipinfo.io and ipapi.co count what an address asks, and refuse it for the rest of the day (#334). */
export const TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
/** Every echo the geo probe may ask (for the system-TUN check of direct routes). */
export const GEO_PROBE_URLS = [DOMESTIC_ECHO_URL, TRACE_URL, ...GEO_ECHO_URLS] as const;
export const GEO_PROBE_BUDGET_MS = 4000;

export interface EgressSide {
  ip: string; country?: string; timezone?: string;
  /** The echoed city's position (#80). */
  coords?: { latitude: number; longitude: number };
  /** The service that named the time zone. */
  by?: string;
  /** The country Cloudflare had at that moment for the same path. It answers everybody, so it tells a move from two services that disagree. */
  said?: string;
  /** The address of the other family that the same line has: IPv6 for one site, IPv4 for the next. */
  other?: string;
}
export interface EgressGeo {
  domestic: EgressSide | null;
  international: EgressSide | null;
  /** Whether the two sides leave through different exits; null when that cannot be known. */
  mismatch: boolean | null;
  /** One side answered over IPv6 and the other over IPv4 (#80): different addresses alone prove nothing then. */
  dualStack?: boolean;
  observedAt: string;
}
/** What services said of addresses before (exits.ts keeps it), and who refused to say anything. `old`: long enough ago to ask again. */
export interface Places {
  of(ip: string): Omit<EgressSide, 'ip'> & { old?: true } | undefined;
  note(side: EgressSide): void;
  refused(service: string): void;
}
export type GeoAlignment = 'aligned' | 'ambiguous-split-egress' | 'drift' | 'host' | 'explicit' | 'unverified';
export interface GeoDecision {
  geo: PersonaGeo;
  alignment: GeoAlignment;
  changed: boolean;
  countries?: { domestic?: string; international?: string };
}

const IP = /^[\da-f:.]+$/i;

/** {ip, country, timezone} from the JSON of ipinfo.io, GeoJS or ipapi.co. */
export function parseGeoEcho(text: string): EgressSide | null {
  let data: Record<string, unknown>;
  try { data = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
  const ip = typeof data.ip === 'string' && IP.test(data.ip) ? data.ip : undefined;
  const code = [data.country_code, data.country].find(value => typeof value === 'string' && /^[A-Za-z]{2}$/.test(value)) as string | undefined;
  if (!ip) return null;
  const country = code?.toUpperCase(), vague = onlyTheCountry(data), coords = vague ? undefined : echoedCoords(data);
  const zone = typeof data.timezone === 'string' && !(vague && country && usualZone(country)) ? data.timezone : undefined;
  return { ip, ...(country ? { country } : {}), ...(zone ? { timezone: zone } : {}), ...(coords ? { coords } : {}) };
}

/**
 * Of many addresses, those of data centres above all, a service knows the country and nothing more, and then answers with
 * the middle of it: for the United States a lake in Kansas, in the zone of Chicago. That names no place. GeoJS leaves city
 * and region out and says 1000 km; ipapi.co writes null.
 */
const onlyTheCountry = (data: Record<string, unknown>): boolean => !data.city && !data.region && ('city' in data || Number(data.accuracy) >= 500);

/** ipinfo.io writes `loc: "35.68,139.69"`, ipapi.co `latitude` and `longitude` as numbers, GeoJS as text. */
function echoedCoords(data: Record<string, unknown>): EgressSide['coords'] {
  const pair = typeof data.loc === 'string' ? data.loc.split(',') : [data.latitude, data.longitude];
  const [latitude = NaN, longitude = NaN] = pair.map(part => typeof part === 'number' || typeof part === 'string' && part.trim() ? Number(part) : NaN);
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : undefined;
}

/** {ip, country} from the ipip.net text echo ("当前 IP：192.0.2.4  来自于：中国 上海 上海  移动"). */
export function parseDomesticEcho(text: string): EgressSide | null {
  const ip = text.match(/\bIP\s*[:：]\s*([\da-f:.]+)/i)?.[1];
  if (!ip) return null;
  const place = text.match(/来自于\s*[:：]\s*([^\r\n]+)/)?.[1];
  const country = place ? normalizeRegionCode(place) ?? regionByName(place) : undefined;
  return { ip, ...(country ? { country } : {}) };
}

/** {ip, country} from Cloudflare's trace, a line for each fact. */
export function parseTrace(text: string): EgressSide | null {
  const ip = /^ip=([\da-f:.]+)$/im.exec(text)?.[1], country = /^loc=([A-Z]{2})$/m.exec(text)?.[1];
  // XX: Cloudflare does not know. T1: Tor.
  return ip ? { ip, ...(country && country !== 'XX' ? { country } : {}) } : null;
}

/** What a reader says of such an answer (`HTTP 429`), or the answer itself where it comes as a page like any other. */
const REFUSED = /\b(403|429)\b|rate ?limit/i;

/** A ReadEcho over a fetch (a profile's session fetch): no cookies, bounded body, its own timeout. */
export function echoReader(fetchFn: typeof fetch, timeoutMs = GEO_PROBE_BUDGET_MS): ReadEcho {
  return async url => {
    const signal = AbortSignal.timeout(timeoutMs);
    return (await readLimited(await fetchFn(url, { credentials: 'omit', signal }), 8192, signal)).toString('utf8');
  };
}

function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise.catch(() => fallback), new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); })])
    .finally(() => clearTimeout(timer));
}

/**
 * Whether two answers show two exits (#80). Two addresses of one family are compared as addresses. An IPv6 and an IPv4
 * address always differ, also on one dual-stack line, so then the countries decide; without both countries it is unknown.
 */
export function compareExits(a: EgressSide | null, b: EgressSide | null): Pick<EgressGeo, 'mismatch' | 'dualStack'> {
  if (!a || !b) return { mismatch: null };
  const families = [isIP(a.ip), isIP(b.ip)];
  if (families.includes(0) || families[0] === families[1]) return { mismatch: a.ip !== b.ip };
  return { mismatch: a.country && b.country ? a.country !== b.country : null, dualStack: true };
}

/** The place of an address that somebody has named before. Where Cloudflare has another country for it by now, somebody else has the address. */
function known(side: EgressSide | null, places: Places | undefined, traced = false): { place: EgressSide; old: boolean } | undefined {
  const { old = false, ...place } = side && places?.of(side.ip) || {};
  if (!side || !place.country || traced && place.said && side.country && place.said !== side.country) return undefined;
  return { place: { ...place, ip: side.ip, ...(traced && side.country ? { said: side.country } : {}) }, old };
}

/**
 * Keeps what a service said of an exit, and with it the country Cloudflare had for it. One line often has an IPv6 address
 * for one site and an IPv4 address for the next: where both are in one country, they have one place. Two countries are two
 * exits, and what is said of the one is not kept for the other: another profile may share the IPv6 line and leave
 * elsewhere over IPv4.
 */
function keepPlace({ other: _other, ...side }: EgressSide, address: EgressSide | null, places: Places | undefined): void {
  const { said: _said, ...alone } = side, one = !address || address.country === side.country || networkOf(address.ip) === networkOf(side.ip);
  places?.note(one ? side : alone);
  if (one && address && address.ip !== side.ip) places?.note({ ...side, ip: address.ip });
}

/** Both sides of the egress, read through `read`, in at most `budgetMs` (a side that does not answer in time is null). */
export async function probeEgressGeo(read: ReadEcho, budgetMs = GEO_PROBE_BUDGET_MS, places?: Places): Promise<EgressGeo> {
  /** The best there is as long as no service has answered: the place from long ago, or the address and its country. */
  let abroad: EgressSide | null = null;
  const international = (async () => {
    // A new address is asked about twice, so the first question gets a quarter of the time; one that stays silent costs no more.
    const address = places ? await within(read(TRACE_URL).then(parseTrace), budgetMs / 4, null) : null, before = known(address, places, true);
    abroad = before?.place ?? (address && { ...address, ...(address.country ? { said: address.country } : {}) });
    if (before && !before.old) return before.place;
    for (const url of GEO_ECHO_URLS) {
      const text = await read(url).catch(error => String(error)), answer = parseGeoEcho(text), { hostname } = new URL(url);
      if (answer) {
        const side: EgressSide = { ...answer, ...(isTimeZone(answer.timezone) ? { by: hostname } : {}), ...(address?.country ? { said: address.country } : {}), ...(address && isIP(address.ip) !== isIP(answer.ip) ? { other: address.ip } : {}) };
        keepPlace(side, address, places);
        return side;
      }
      if (REFUSED.test(text)) places?.refused(hostname);
    }
    return null;
  })();
  const [local, overseas] = await Promise.all([
    within(read(DOMESTIC_ECHO_URL).then(parseDomesticEcho), budgetMs, null),
    within(international, budgetMs, null)
  ]);
  const domestic = known(local, places)?.place ?? local, seen = overseas ?? abroad;
  return { domestic, international: seen, ...compareExits(domestic, seen), observedAt: new Date().toISOString() };
}

/** This machine's own time zone and languages, as a geo (`geo: "host"`, and split egress). */
export function hostGeo(locale: string, timezone: string): PersonaGeo {
  const tag = locale.replace('_', '-') || 'en-US';
  const base = tag.split('-')[0];
  const languages = base && base !== tag ? [tag, base] : [tag];
  const country = tag.split('-')[1]?.toUpperCase() ?? '';
  return {
    country, region: country, timezone, locale: tag, languages,
    acceptLanguage: languages.map((item, i) => i ? `${item};q=${(1 - i / 10).toFixed(1)}` : item).join(','), source: 'host'
  };
}

/** The host geo of the process asking (Intl's own answer); Electron passes app.getLocale() instead. */
export function processHostGeo(locale?: string): PersonaGeo {
  const resolved = Intl.DateTimeFormat().resolvedOptions();
  return hostGeo(locale || resolved.locale, resolved.timeZone);
}

function decision(current: PersonaGeo, geo: PersonaGeo, alignment: GeoAlignment, countries?: GeoDecision['countries']): GeoDecision {
  return { geo, alignment, changed: !sameGeo(current, geo), ...(countries ? { countries } : {}) };
}

interface GeoInput {
  setting: GeoSetting; poolRegion?: string; poolNode?: string; egress?: EgressGeo | null; host: PersonaGeo; current: PersonaGeo;
  /** The profile leaves by this computer's own connection, not by a proxy or a pool node. */
  ownLine?: boolean;
}

/** The time zones of a country, by ICU. A function in newer engines, a property in Node 22. */
function zonesOf(country: string): string[] {
  const locale = new Intl.Locale(`und-${country}`) as { getTimeZones?(): string[]; timeZones?: string[] };
  return locale.getTimeZones?.() ?? locale.timeZones ?? [];
}

/** What a profile gets in a country with several zones when nobody names one. */
const usualZone = (country: string): string | undefined => zonesOf(country).length > 1 ? geoForCountry(country, undefined, 'ip')?.timezone : undefined;

/**
 * Whether a profile is still where it was measured, although this answer names another place, or less of one. The services
 * disagree about many addresses, and which of them answers changes from day to day with who refuses (#334): an account
 * would be in Toronto today and in Chicago tomorrow, without having moved. So its place holds until the service that
 * named it says otherwise, or until Cloudflare has another country for the path than it had then. And a country is no time
 * zone (#318): where only that is known, what was measured there stays.
 */
export function samePlace(side: EgressSide, current: PersonaGeo, poolNode: string | undefined): boolean {
  if (current.source !== 'ip' || current.via !== poolNode) return false;
  const same = current.country === side.country, named = isTimeZone(side.timezone);
  if (!named && same) return true;
  // The first service that names another zone puts a guess right.
  const before = mayBeGuessed(current) && side.timezone !== current.timezone ? undefined : namedBy(current);
  if (named && (before ? before === (side.by ?? FIRST_ASKED) : same)) return false;
  if (side.said && current.said) return side.said === current.said;
  return same || side.said === current.country || poolNode !== undefined;
}

const FIRST_ASKED = new URL(GEO_ECHO_URLS[0]).hostname;
/** Who named the zone of an account; undefined: nobody yet, only its country was known. Up to 0.38 nobody noted it, and the same service was asked first then. */
const namedBy = ({ by, said }: PersonaGeo): string | undefined => by ?? (said ? undefined : FIRST_ASKED);
/** An account from before 0.39 in the zone that the table has for a country with several: a service named it, or it is a guess of a day when none did (#318). */
const mayBeGuessed = ({ by, said, country, timezone }: PersonaGeo): boolean => !by && !said && usualZone(country) === timezone;

/** The geo of a measured side. With nothing measured yet, a profile on this computer's own line takes its time zone where that lies in the country. */
function geoOfSide(side: EgressSide | undefined | null, { current, host, poolNode, ownLine }: GeoInput): PersonaGeo | undefined {
  if (!side?.country) return undefined;
  const said = side.said ? { said: side.said } : {};
  if (samePlace(side, current, poolNode)) {
    // What may be a guess stays one until a service names a zone.
    if (!side.said || side.said === current.said || mayBeGuessed(current) && !isTimeZone(side.timezone)) return current;
    // With the first note of what Cloudflare says, an account from before 0.39 would count as one that nobody has placed (#356).
    const by = namedBy(current);
    return { ...current, ...(by ? { by } : {}), ...said };
  }
  const named = isTimeZone(side.timezone), zone = named ? side.timezone : ownLine && zonesOf(side.country).includes(host.timezone) ? host.timezone : undefined;
  const geo = geoForCountry(side.country, zone, 'ip', side.coords);
  return geo && { ...geo, ...(poolNode ? { via: poolNode } : {}), ...(named && side.by ? { by: side.by } : {}), ...said };
}

/**
 * The Persona geo a profile should present at launch (issue #15):
 * - `host`: this machine's own; `<country code>`: that country (source node);
 * - `domestic` / `international`: the country and time zone that side of the egress reports;
 * - `auto`: the egress, when both sides agree on the country (or only one answered), with the echo's IANA time zone
 *   (an echo that names none: geoOfSide); without any answer what was measured earlier through the same pool node, then
 *   that node's label. When the two sides leave in different countries (a rule-based TUN), which one the profile's sites
 *   see cannot be known: the host geo is kept and the split reported. A profile on a pool node leaves through that node,
 *   so there the international side counts.
 * Without an answer the current geo stays (the time zone never changes while the profile runs).
 */
export function alignGeo(input: GeoInput): GeoDecision {
  const { setting, current, host, egress } = input;
  if (setting === 'host') return decision(current, host, 'host');
  if (setting !== 'auto' && setting !== 'domestic' && setting !== 'international') return decision(current, geoForRegion(setting, 'node'), 'explicit');
  if (setting === 'domestic' || setting === 'international') {
    const geo = geoOfSide(setting === 'domestic' ? egress?.domestic : egress?.international, input);
    return geo ? decision(current, geo, 'explicit') : decision(current, current, 'unverified');
  }
  // What sites see is the measured exit (country and its own time zone). A pool node's name is only a label: it decides
  // until something was measured (#60: a "US" node that exits in Los Angeles is Los Angeles, not New York; #179).
  const region = normalizeRegionCode(input.poolRegion);
  const domestic = egress?.domestic ?? undefined, international = egress?.international ?? undefined;
  const countries = { ...(domestic?.country ? { domestic: domestic.country } : {}), ...(international?.country ? { international: international.country } : {}) };
  const split = Boolean(domestic && international && domestic.ip !== international.ip && (domestic.country !== international.country || !domestic.country));
  const pooled = Boolean(region || input.poolNode);
  if (!split || pooled) {
    const geo = geoOfSide(measuredSide(egress), input);
    if (geo) return decision(current, geo, 'aligned', countries);
  }
  if (input.poolNode && current.source === 'ip' && current.via === input.poolNode) return decision(current, current, 'aligned', countries);
  if (region) return decision(current, geoForRegion(region, 'node'), 'aligned', countries);
  if (split) return decision(current, host, 'ambiguous-split-egress', countries);
  return decision(current, current, current.source === 'host' ? 'host' : 'unverified');
}

/** The side whose country counts for a profile behind one exit: the international one, as most sites ask from there. */
export function measuredSide(egress: EgressGeo | null | undefined): EgressSide | undefined {
  return [egress?.international, egress?.domestic].find(side => side?.country) ?? undefined;
}

/**
 * What a pool node is called and where it was measured to leave (#179). The label never decides against a measurement; a
 * difference is worth knowing, because the provider's other labels may be as wrong.
 */
export interface NodeExit { node: string; label?: string; measured?: string; status: 'match' | 'mismatch' | 'unknown'; observedAt?: string }
export function nodeExit(node: string, label: string | undefined, egress: EgressGeo | null | undefined, stored?: PersonaGeo): NodeExit {
  const side = measuredSide(egress), measured = side?.country ?? (stored?.source === 'ip' && stored.via === node ? stored.country : undefined);
  const status = !measured || !label ? 'unknown' : measured === label ? 'match' : 'mismatch';
  return { node, ...(label ? { label } : {}), ...(measured ? { measured } : {}), status, ...(side && egress ? { observedAt: egress.observedAt } : {}) };
}

/**
 * Where the last probe saw an explicitly selected country's traffic leave (issue #53), reported beside the selection and
 * never instead of it: `match`, `mismatch` (one country, a different one), `split` (the two sides disagree, so which one
 * sites see is unknown) or `unknown` (no side named a country). Reading it changes nothing and probes nothing.
 */
export type ObservedRouteStatus = 'match' | 'mismatch' | 'split' | 'unknown';
export interface ObservedRoute { configured: string; status: ObservedRouteStatus; observed?: string; countries: { domestic: string | null; international: string | null }; observedAt?: string }

export function observedRoute(configured: string, egress: EgressGeo | null | undefined): ObservedRoute {
  const countries = { domestic: egress?.domestic?.country ?? null, international: egress?.international?.country ?? null };
  const at = egress?.observedAt ? { observedAt: egress.observedAt } : {};
  const seen = egressCountry(egress);
  if (seen.split) return { configured, status: 'split', countries, ...at };
  if (!seen.country) return { configured, status: 'unknown', countries, ...at };
  return { configured, status: seen.country === configured ? 'match' : 'mismatch', observed: seen.country, countries, ...at };
}

/** Whether the egress seen now still leaves where the persona says (the report; a launch re-aligns). */
export function egressCountry(egress: EgressGeo | null | undefined): { country?: string; split: boolean } {
  const d = egress?.domestic?.country, i = egress?.international?.country;
  if (d && i && d !== i) return { split: true };
  return { country: i ?? d, split: false };
}
