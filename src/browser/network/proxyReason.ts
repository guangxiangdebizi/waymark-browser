import { lookup } from 'node:dns/promises';
import { connect, isIP } from 'node:net';
import { directHostProblem, goesDirect } from '../../core/hostPatterns.js';
import { isPrivateAddress, isPrivateName } from '../../core/privateAddress.js';
import type { AppConfig } from '../../types.js';
import { DEFAULT_PROFILE, describeRoute, profileSettings, PROXY_ERRORS, proxyPlan, routeFor } from '../../profiles.js';
import { netErrorOf } from './navError.js';
import { localLookupRules } from './ProfileTransport.js';
import { systemProxyFor } from './systemProxy.js';

/**
 * Whether the proxy is the reason an address did not load, and what the profile's owner can do about it. Two cases: the
 * proxy itself failed; or the address is one of this computer's own network, which a proxy outside of it cannot reach.
 *
 * For the second case Waymark looks and does nothing else. It asks the resolver only in profiles whose browser asks it as
 * well (a proxied profile keeps the names of its sites from it, so there the name stays unasked), it opens a connection
 * only to a private address and sends nothing over it, and it never loads the page around the proxy: that would show the
 * site this computer's own address, which is the owner's decision (`directHosts`).
 */
export interface Checks {
  lookup(host: string): Promise<string[]>;
  /** Whether something takes a connection there. */
  answers(address: string, port: number): Promise<boolean>;
  systemProxy(url: string): Promise<string | undefined>;
}
const LOOKUP_MS = 2000, CONNECT_MS = 1500;
const within = <T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<T>(done => { timer = setTimeout(() => done(otherwise), ms); })]).catch(() => otherwise).finally(() => clearTimeout(timer));
};
const CHECKS: Checks = {
  lookup: host => within(lookup(host, { all: true, verbatim: true }).then(found => found.map(({ address }) => address)), LOOKUP_MS, []),
  answers: (address, port) => new Promise(done => {
    const socket = connect({ host: address, port }), end = (open: boolean) => { socket.destroy(); done(open); };
    socket.setTimeout(CONNECT_MS, () => end(false)).once('connect', () => end(true)).once('error', () => end(false));
  }),
  systemProxy: systemProxyFor
};

/** Failures of the way to a site, as far as a proxy can cause them. A certificate or an answer of the site itself is none. */
const ON_THE_WAY = /^ERR_(?:PROXY_|TUNNEL_|SOCKS_|MANDATORY_PROXY_|NO_SUPPORTED_PROXIES|EMPTY_RESPONSE|CONNECTION_|ADDRESS_|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|SSL_PROTOCOL_ERROR|SOCKET_NOT_CONNECTED|TIMED_OUT)/;
/** What a proxy says when it cannot reach the host behind it. */
const GATEWAY = new Set([502, 503, 504]);
const isLoopback = (address: string) => /^127\./.test(address) || address === '::1';
/**
 * 198.18.0.0/15 is set aside for tests (RFC 2544). Networks use it inside, and so do proxy programs that answer every
 * lookup with a placeholder from it. Which of the two it is shows a name that cannot exist (RFC 6761).
 */
const isTestRange = (address: string) => /^198\.1[89]\./.test(address), NO_SUCH_NAME = 'waymark.invalid';

/** The call that puts a host on the list, with what is on it already: the list is set as a whole. */
function around(config: AppConfig, profile: string, host: string): { say: string; example?: Record<string, unknown> } {
  // The list knows no addresses in IPv6 notation; there the finding stands without a call that would be refused.
  if (directHostProblem(host)) return { say: `directHosts (docs/proxy.md) takes hosts around the proxy by name: open this one under a name and put the name on the list.` };
  const { directHosts, profiles } = profileSettings(config);
  const example = profile === DEFAULT_PROFILE ? { tool: 'network', action: 'settings', directHosts: [...directHosts, host] } : { tool: 'profiles', action: 'configure', profile, directHosts: [...profiles.get(profile)?.directHosts ?? [], host] };
  const { tool, ...rest } = example, call = `${tool} ${JSON.stringify(rest)}`;
  return { say: `If this profile may show ${host} this computer's own address, add it to directHosts (${call}); hosts on that list go around the proxy (docs/proxy.md).`, example };
}

/** What went wrong. `startedWith`: the direct hosts a running browser of the profile was started with, if one runs. */
export interface Failure { error?: unknown; status?: number; startedWith?: (profile: string) => string[] | undefined }

export async function proxyReason(config: AppConfig, profileOf: () => Promise<string>, address: string | undefined, failure: Failure, checks: Partial<Checks> = {}): Promise<Record<string, unknown> | undefined> {
  const code = failure.error === undefined ? '' : netErrorOf(failure.error) ?? '';
  if (!address || !/^https?:/i.test(address) || !(failure.status === undefined ? ON_THE_WAY.test(code) || PROXY_ERRORS.test(code) : GATEWAY.has(failure.status))) return undefined;
  const profile = await profileOf(), route = routeFor(config, profile, address);
  if (route.via === 'directHosts') {
    const started = failure.startedWith?.(profile), { hostname } = new URL(address);
    return started && !goesDirect(started, hostname) ? { profile, hint: `${hostname} was put on directHosts after the browser of profile ${profile} had started, so it still went to the proxy. ${profile === DEFAULT_PROFILE ? 'Start Waymark again' : `Close the profile's browser (profiles ${JSON.stringify({ action: 'park', profile })}, or close its tabs)`} and open the page again.` } : undefined;
  }
  if (route.server.kind === 'direct') return undefined;
  const told = { profile, ...describeRoute(route) };
  const own = await ownNetwork(config, profile, new URL(address), route.server.kind === 'system', { ...CHECKS, ...checks });
  if (own) return { ...told, ...own };
  return failure.status === undefined && PROXY_ERRORS.test(code)
    ? { ...told, hint: `The proxy failed, not necessarily the site: ${told.proxy} (${told.via}, profile ${profile}). Check that the proxy runs and accepts this address, or change the proxy settings (docs/proxy.md).` } : undefined;
}

/** What says that a host belongs to this computer's own network and would answer without the proxy; undefined when nothing does. */
async function ownNetwork(config: AppConfig, profile: string, url: URL, system: boolean, checks: Checks): Promise<Record<string, unknown> | undefined> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, ''), numeric = isIP(host) > 0;
  const answer = system ? await checks.systemProxy(url.href) : undefined;
  // The system sends it straight already, or there is no proxy: then the proxy is not the reason.
  if (answer && /^DIRECT\b/i.test(answer)) return undefined;
  const proxy = system && answer ? { proxy: `system (${answer.split(';')[0].trim()})` } : {}, { say, example } = around(config, profile, host), shown = example ? { example } : {};
  const plan = proxyPlan(config, profile, 'DIRECT'), asked = numeric || plan.mode !== 'pool' && localLookupRules(plan) === undefined;
  if (!asked) return isPrivateName(host) ? { ...proxy, hint: `${host} is a name for a private network, and profile ${profile} sends every name to its proxy, which can hardly know it. Waymark did not look it up, because this profile keeps names from the resolver of this computer. ${say}`, ...shown } : undefined;
  // This computer itself is behind a name that its hosts file gives, for a site under development; a page may not open it where the owner says so.
  const inside = (item: string) => isPrivateAddress(item) && (!isLoopback(item) || !numeric && !config.network?.blockLoopback) || isTestRange(item);
  // A name of an own network may have a public address beside the private one; only the private ones are tried.
  const addresses = (numeric ? [host] : await checks.lookup(host)).filter(inside);
  if (!addresses.length || !numeric && addresses.every(isTestRange) && (await checks.lookup(NO_SUCH_NAME)).some(isTestRange)) return undefined;
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const open = (await Promise.all(addresses.slice(0, 4).map(async item => await checks.answers(item, port) ? item : undefined))).find(Boolean);
  if (!open) return undefined;
  return { ...proxy, directAddress: `${open}:${port}`, ...shown,
    hint: `The proxy is the likely reason: ${numeric ? `${host} is` : `${host} is ${open},`} an address that only this computer's own network has, the request went to the proxy, and ${open}:${port} takes a connection without it. Nothing was sent there. ${say}` };
}
