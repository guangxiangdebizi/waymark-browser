import { policyOf, type Policy } from './roadPolicy.js';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';

/** What a subscription is called where its address, which often holds the key to the account, has no business. */
export const feedKey = (url: string) => createHash('sha256').update(url).digest('hex').slice(0, 16);

/** A list of nodes that anybody can read, or a page that names such lists (#321, #322). */
export interface PublicList {
  url: string;
  /** Where the address is a page that names lists: how many are read, in the order of the page, which has the newest first (feedBook.ts). */
  latest?: number;
}

export interface NetworkOptions extends Policy {
  subscriptions: string[];
  /**
   * Their nodes serve only profiles that keep no sign-ins (cookies.anonymous), as whoever runs such a node sees where the
   * traffic goes. Not among the subscriptions, so that an older Waymark leaves them alone and gives them to nobody. Nothing
   * in them is secret, so they need no key store, which a Waymark that was started without a signed-in desktop does not have.
   */
  publicLists?: PublicList[];
  /** Single nodes beside the feeds: share links, or Clash proxies as JSON text. */
  nodes?: string[];
  refreshMinutes: number;
  failover: 'off' | 'same-region';
  nodeRegions: Record<string, string>;
  checkEgress: boolean;
  /** With checkEgress: whether the profiles listing also asks which resolver looks up names for a proxied profile (#60). */
  checkDns: boolean;
  /** With checkEgress: for how many days the place of an address counts as known once a service has named it; 0 asks at every start. Left out, 7 (src/browser/network/exits.ts). */
  placeDays?: number;
  /** Per-egress health ledger and circuit breaker (issue #9); see egressHealthSettings. */
  egressHealth?: EgressHealthOptions;
  /** Where the managed core comes from; left out, the pinned GitHub release asset (see coreSettings). */
  core?: CoreOptions;
  /** Operator-approved resolvers for node hosts of one subscription (see resolverSettings). */
  resolvers?: NodeResolverOptions[];
  /** Whether web pages from elsewhere are kept from every loopback port, not only Waymark's own (src/core/auth/loopbackGuard.ts). */
  blockLoopback?: boolean;
  /** With blockLoopback: ports such pages may still reach, for a dev server or a helper app. Never one of Waymark's own. */
  allowLoopbackPorts?: number[];
  /** How many profiles with a route of their own may be given one exit; left out, 1 (src/browser/network/sharedExits.ts). */
  maxProfilesPerExit?: number;
  sharingPurpose?: string;
  /** Open connections through the local proxy bridge, of all profiles together; 0 is no limit. Left out, it grows with the profiles (ProxyBridge.ts). */
  maxBridgeConnections?: number;
  /** HTTP headers accepted on both sides of a managed listener. */
  ingressHeaderBytes?: number;
  /** Time to wait for a CONNECT or Upgrade response, not an idle timeout on an established tunnel. */
  ingressHandshakeMs?: number;
  testConcurrency?: number;
}

/**
 * The circuit breaker of each proxied egress (a proxy address or a pool node). A navigation failure counts against the
 * egress only when its protocol code implicates the path (TypedNavFailure.egressSuspect); a site's HTTP error proves
 * the tunnel works. The breaker opens after `consecutiveFailuresToTrip` such failures in a row, or when at least
 * `minSamples` of the last `windowSize` navigations were tried and the share of egress failures reaches
 * `failureRateThreshold`. While open, navigations through it fail fast with EGRESS_DEGRADED; a background probe every
 * `probeIntervalMs` (bounded by `probeTimeoutMs`, aimed at `probeUrl` or the origin that failed) closes it again, and
 * after `cooldownMs` without a verdict one real navigation is let through as the trial.
 */
export interface EgressHealthOptions {
  enabled: boolean;
  windowSize: number;
  minSamples: number;
  consecutiveFailuresToTrip: number;
  failureRateThreshold: number;
  cooldownMs: number;
  probeIntervalMs: number;
  probeUrl?: string;
  probeTimeoutMs: number;
}

export const DEFAULT_EGRESS_HEALTH: Readonly<EgressHealthOptions> = Object.freeze({
  enabled: true, windowSize: 50, minSamples: 5, consecutiveFailuresToTrip: 3, failureRateThreshold: 0.75,
  cooldownMs: 15000, probeIntervalMs: 5000, probeTimeoutMs: 4000
});

/** network.egressHealth, checked; a mistake names the setting. Leaving it out keeps the defaults. */
export function egressHealthSettings(value: unknown): EgressHealthOptions {
  if (value === undefined) return { ...DEFAULT_EGRESS_HEALTH };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('network.egressHealth: expected an object');
  const merged = { ...DEFAULT_EGRESS_HEALTH, ...(value as Partial<EgressHealthOptions>) };
  if (typeof merged.enabled !== 'boolean') throw new Error('network.egressHealth.enabled: expected a boolean');
  const ranges: Array<[keyof EgressHealthOptions, number, number]> = [
    ['windowSize', 1, 1000], ['minSamples', 1, 1000], ['consecutiveFailuresToTrip', 1, 1000],
    ['cooldownMs', 1, 3_600_000], ['probeIntervalMs', 10, 3_600_000], ['probeTimeoutMs', 10, 120_000]
  ];
  for (const [key, min, max] of ranges) {
    const number = merged[key];
    if (!Number.isInteger(number) || (number as number) < min || (number as number) > max) throw new Error(`network.egressHealth.${key}: expected a whole number from ${min} to ${max}`);
  }
  if (typeof merged.failureRateThreshold !== 'number' || !(merged.failureRateThreshold > 0 && merged.failureRateThreshold <= 1)) throw new Error('network.egressHealth.failureRateThreshold: expected a number above 0 and at most 1');
  if (merged.probeUrl !== undefined) {
    let url: URL | undefined;
    try { url = new URL(String(merged.probeUrl)); } catch { url = undefined; }
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('network.egressHealth.probeUrl: expected an HTTP(S) URL without userinfo');
    merged.probeUrl = url.href;
  }
  return merged;
}

export function networkSettings(value: unknown): NetworkOptions {
  const empty: NetworkOptions = { subscriptions: [], refreshMinutes: 60, failover: 'off', nodeRegions: {}, checkEgress: true, checkDns: true };
  if (value === undefined) return empty;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('network: expected an object');
  const { subscriptions = [], publicLists, nodes, refreshMinutes = 60, failover = 'off', nodeRegions = {}, checkEgress = true, checkDns = true, egressHealth, core, resolvers, blockLoopback, allowLoopbackPorts, maxProfilesPerExit, maxBridgeConnections, testConcurrency, placeDays } = value as Record<string, unknown> & Partial<NetworkOptions>;
  if (!Array.isArray(subscriptions) || subscriptions.length > 32) throw new Error('network.subscriptions: expected up to 32 URLs');
  const urls = subscriptions.map((value, i) => feedAddress(value, `network.subscriptions[${i}]`));
  if (nodes !== undefined && (!Array.isArray(nodes) || nodes.length > 256 || nodes.some(node => typeof node !== 'string' || !node.trim() || node.length > 8192))) throw new Error('network.nodes: expected up to 256 share links or Clash proxies as JSON text');
  if (!Number.isInteger(refreshMinutes) || refreshMinutes < 1 || refreshMinutes > 10080) throw new Error('network.refreshMinutes: expected 1-10080 minutes');
  if (failover !== 'off' && failover !== 'same-region') throw new Error('network.failover: expected off or same-region');
  if (!nodeRegions || typeof nodeRegions !== 'object' || Array.isArray(nodeRegions) || Object.values(nodeRegions).some(value => typeof value !== 'string' || !/^[a-z0-9-]{2,12}$/i.test(value))) {
    throw new Error('network.nodeRegions: expected a map of node names to region codes');
  }
  if (typeof checkEgress !== 'boolean') throw new Error('network.checkEgress: expected a boolean');
  if (typeof checkDns !== 'boolean') throw new Error('network.checkDns: expected a boolean');
  if (blockLoopback !== undefined && typeof blockLoopback !== 'boolean') throw new Error('network.blockLoopback: expected a boolean');
  if (allowLoopbackPorts !== undefined && (!Array.isArray(allowLoopbackPorts) || allowLoopbackPorts.some(port => !Number.isInteger(port) || port < 1 || port > 65535))) throw new Error('network.allowLoopbackPorts: expected a list of port numbers');
  if (maxProfilesPerExit !== undefined && (!Number.isInteger(maxProfilesPerExit) || maxProfilesPerExit < 1 || maxProfilesPerExit > 100)) throw new Error('network.maxProfilesPerExit: expected a whole number from 1 to 100');
  if (maxBridgeConnections !== undefined && !(Number.isInteger(maxBridgeConnections) && maxBridgeConnections >= 0)) throw new Error('network.maxBridgeConnections: expected a whole number, 0 for no limit');
  const { ingressHeaderBytes, ingressHandshakeMs } = value as Partial<NetworkOptions>;
  if (ingressHeaderBytes !== undefined && (!Number.isSafeInteger(ingressHeaderBytes) || ingressHeaderBytes < 1)) throw new Error('network.ingressHeaderBytes: expected a positive whole number');
  if (ingressHandshakeMs !== undefined && (!Number.isSafeInteger(ingressHandshakeMs) || ingressHandshakeMs < 0)) throw new Error('network.ingressHandshakeMs: expected milliseconds or 0 to disable');
  if (testConcurrency !== undefined && (!Number.isSafeInteger(testConcurrency) || testConcurrency < 1)) throw new Error('network.testConcurrency: expected a positive whole number');
  if (placeDays !== undefined && !(Number.isInteger(placeDays) && placeDays >= 0)) throw new Error('network.placeDays: expected a whole number of days, 0 to ask at every start');
  return {
    subscriptions: [...new Set(urls)], ...(publicLists !== undefined ? publicListSettings(publicLists) : {}), ...(nodes?.length ? { nodes: [...new Set(nodes)] } : {}), refreshMinutes, failover, nodeRegions, checkEgress, checkDns,
    ...(egressHealth !== undefined ? { egressHealth: egressHealthSettings(egressHealth) } : {}),
    ...(core !== undefined ? { core: coreSettings(core) } : {}),
    ...(resolvers !== undefined ? { resolvers: resolverSettings(resolvers, urls) } : {}),
    ...(blockLoopback !== undefined ? { blockLoopback } : {}), ...(allowLoopbackPorts !== undefined ? { allowLoopbackPorts: [...new Set(allowLoopbackPorts)] } : {}),
    ...(testConcurrency !== undefined ? { testConcurrency } : {}),
    ...(ingressHeaderBytes !== undefined ? { ingressHeaderBytes } : {}),
    ...(ingressHandshakeMs !== undefined ? { ingressHandshakeMs } : {}),
    ...policyOf(value as Policy),
    ...(typeof (value as NetworkOptions).sharingPurpose === 'string' ? { sharingPurpose: (value as NetworkOptions).sharingPurpose!.trim() } : {}),
    ...(maxProfilesPerExit !== undefined ? { maxProfilesPerExit } : {}), ...(maxBridgeConnections !== undefined ? { maxBridgeConnections } : {}), ...(placeDays !== undefined ? { placeDays } : {})
  };
}

function feedAddress(value: unknown, where: string): string {
  try {
    if (typeof value !== 'string') throw new Error();
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
    return url.href;
  } catch { throw new Error(`${where}: expected an HTTP(S) URL without userinfo or fragment`); }
}

function publicListSettings(value: unknown): Pick<NetworkOptions, 'publicLists'> {
  if (!Array.isArray(value)) throw new Error('network.publicLists: expected a list of { url, latest }');
  const lists = value.map((entry, i): PublicList => {
    const where = `network.publicLists[${i}]`, given = typeof entry === 'string' ? { url: entry } : entry;
    if (!plainObject(given)) throw new Error(`${where}: expected { url, latest }`);
    const { url, latest } = given;
    if (latest !== undefined && !(Number.isInteger(latest) && (latest as number) >= 1)) throw new Error(`${where}.latest: expected a whole number of lists from 1 up`);
    return { url: feedAddress(url, `${where}.url`), ...(latest !== undefined ? { latest: latest as number } : {}) };
  });
  const once = [...new Map(lists.map(list => [list.url, list])).values()];
  return once.length ? { publicLists: once } : {};
}

/**
 * Where the managed proxy core comes from (issues #52, #56). Every downloaded or offline archive must match the
 * built-in SHA-256 pin of the pinned release for this platform; `binary` is an operator-approved executable that
 * Waymark runs in place (so a path- or hash-based Windows App Control rule keeps matching) after checking its pin.
 */
export interface CoreOptions {
  binary?: { path: string; sha256: string };
  archive?: string;
  sources: string[];
  github: boolean;
  timeoutSeconds: number;
}

/** A node-host resolver the operator approved for one subscription's hosts under `suffixes` (issue #51). */
export interface NodeResolverOptions {
  /** The subscription URL (configured as its 1-based position in network.subscriptions). */
  subscription: string;
  suffixes: string[];
  /** Normalized: udp://host[:port], tcp://host[:port], tls://host[:port], https://host[:port]/path; a host is an IP or a name. */
  servers: string[];
  /** IP literals that resolve the servers' own host names; required when a server is named by host. */
  bootstrap: string[];
}

const plainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string) {
  const extra = Object.keys(value).find(key => !allowed.includes(key));
  if (extra !== undefined) throw new Error(`${where}: unknown key ${JSON.stringify(extra).slice(0, 40)}`);
}
const SOURCE_PLACEHOLDERS = /\{(?:file|version)\}/g;

export function coreSettings(value: unknown): CoreOptions {
  if (!plainObject(value)) throw new Error('network.core: expected an object');
  onlyKeys(value, ['binary', 'archive', 'sources', 'github', 'timeoutSeconds'], 'network.core');
  const { binary, archive, sources = [], github = true, timeoutSeconds = 300 } = value;
  if (typeof github !== 'boolean') throw new Error('network.core.github: expected a boolean');
  if (!Number.isInteger(timeoutSeconds) || (timeoutSeconds as number) < 10 || (timeoutSeconds as number) > 1800) throw new Error('network.core.timeoutSeconds: expected a whole number from 10 to 1800');
  if (!Array.isArray(sources) || sources.length > 4) throw new Error('network.core.sources: expected up to 4 HTTPS URLs');
  const checkedSources = sources.map((source, i) => {
    let url: URL | undefined;
    try { url = typeof source === 'string' && !/[{}]/.test(source.replace(SOURCE_PLACEHOLDERS, '')) ? new URL(source.replace(SOURCE_PLACEHOLDERS, 'x')) : undefined; } catch { url = undefined; }
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error(`network.core.sources[${i}]: expected an HTTPS URL without userinfo or fragment ({file} and {version} may stand for the release asset)`);
    return (source as string).trim();
  });
  const absolute = (path: unknown, where: string) => {
    if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path)) throw new Error(`${where}: expected an absolute file path`);
    return path;
  };
  const options: CoreOptions = { sources: checkedSources, github, timeoutSeconds: timeoutSeconds as number };
  if (archive !== undefined) options.archive = absolute(archive, 'network.core.archive');
  if (binary !== undefined) {
    if (!plainObject(binary)) throw new Error('network.core.binary: expected { path, sha256 }');
    onlyKeys(binary, ['path', 'sha256'], 'network.core.binary');
    if (typeof binary.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(binary.sha256)) throw new Error('network.core.binary.sha256: expected the executable\'s SHA-256 (64 hex digits)');
    if (archive !== undefined || checkedSources.length || value.github !== undefined) throw new Error('network.core.binary: use either an approved binary or download sources, not both');
    options.binary = { path: absolute(binary.path, 'network.core.binary.path'), sha256: binary.sha256.toLowerCase() };
  } else if (!options.archive && !checkedSources.length && !github) throw new Error('network.core: no source left (set archive, sources, binary, or keep github)');
  return options;
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const isDomain = (name: string) => name.length <= 253 && !isIP(name) && name.split('.').length >= 2 && name.split('.').every(label => DNS_LABEL.test(label)) && /[a-z]/.test(name.split('.').at(-1)!);

export function resolverServer(value: unknown, where: string): { server: string; named: boolean } {
  let url: URL | undefined;
  try { url = typeof value === 'string' ? new URL(isIP(value) ? `udp://${isIP(value) === 6 ? `[${value}]` : value}` : value) : undefined; } catch { url = undefined; }
  const scheme = url?.protocol.slice(0, -1);
  const host = url?.hostname.replace(/^\[|\]$/g, '').toLowerCase() ?? '';
  const valid = url && ['udp', 'tcp', 'tls', 'https'].includes(scheme!) && !url.username && !url.password && !url.search && !url.hash &&
    (scheme === 'https' ? true : !url.pathname || url.pathname === '/') && (isIP(host) || isDomain(host));
  if (!valid) throw new Error(`${where}: expected udp://host[:port], tcp://host[:port], tls://host[:port] or https://host[:port]/path, without userinfo, query or fragment`);
  const hostPart = isIP(host) === 6 ? `[${host}]` : host;
  return { server: `${scheme}://${hostPart}${url!.port ? `:${url!.port}` : ''}${scheme === 'https' ? url!.pathname : ''}`, named: !isIP(host) };
}

export function resolverSettings(value: unknown, subscriptions: string[]): NodeResolverOptions[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('network.resolvers: expected up to 16 entries');
  const claimed: Array<{ subscription: string; suffix: string; index: number }> = [];
  return value.map((entry, i) => {
    const where = `network.resolvers[${i}]`;
    if (!plainObject(entry)) throw new Error(`${where}: expected { subscription, suffixes, servers, bootstrap? }`);
    onlyKeys(entry, ['subscription', 'suffixes', 'servers', 'bootstrap'], where);
    const { subscription, suffixes, servers, bootstrap = [] } = entry;
    if (!Number.isInteger(subscription) || (subscription as number) < 1 || (subscription as number) > subscriptions.length) throw new Error(`${where}.subscription: expected the 1-based position of a configured subscription`);
    const url = subscriptions[(subscription as number) - 1];
    if (!Array.isArray(suffixes) || !suffixes.length || suffixes.length > 16) throw new Error(`${where}.suffixes: expected 1 to 16 domain suffixes`);
    const names = suffixes.map((suffix, j) => {
      const name = typeof suffix === 'string' ? suffix.trim().toLowerCase() : '';
      if (!isDomain(name)) throw new Error(`${where}.suffixes[${j}]: expected a domain of at least two labels, without wildcards`);
      const overlap = claimed.find(item => item.subscription === url && (item.suffix === name || item.suffix.endsWith(`.${name}`) || name.endsWith(`.${item.suffix}`)));
      if (overlap) throw new Error(`${where}.suffixes[${j}]: overlaps network.resolvers[${overlap.index}] for the same subscription`);
      claimed.push({ subscription: url, suffix: name, index: i });
      return name;
    });
    if (!Array.isArray(servers) || !servers.length || servers.length > 4) throw new Error(`${where}.servers: expected 1 to 4 resolvers`);
    const parsed = servers.map((server, j) => resolverServer(server, `${where}.servers[${j}]`));
    if (!Array.isArray(bootstrap) || bootstrap.length > 4 || bootstrap.some(ip => typeof ip !== 'string' || !isIP(ip))) throw new Error(`${where}.bootstrap: expected up to 4 IP addresses`);
    const named = parsed.findIndex(item => item.named);
    if (named >= 0 && !bootstrap.length) throw new Error(`${where}.servers[${named}]: a resolver named by host needs IP addresses in ${where}.bootstrap that look its name up`);
    return { subscription: url, suffixes: names, servers: parsed.map(item => item.server), bootstrap: bootstrap as string[] };
  });
}
