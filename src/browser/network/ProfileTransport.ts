import type { AppConfig } from '../../types.js';
import { bypassList, chromiumGlobs, resolverGlobs } from '../../core/hostPatterns.js';
import { WaymarkError } from '../../errors.js';
import { describeRoute, pacUrl, proxyPlan, requiresLocalBridge, routeFor, usesProxy, type ProxyPlan, type ProxyServer } from '../../profiles.js';
import type { CookieJar } from '../AuthProbe.js';
import { sharedProxyBridgePool } from './ProxyBridge.js';

export type BridgePortResolver = (profile: string, plan: ProxyPlan) => Promise<number>;
const attachedBridgeResolvers = new WeakMap<() => Promise<number>, BridgePortResolver>();

/** Bind a profile's ProxyBridge resolver to its managed-proxy callback so nested launch helpers reuse the same pool. */
export function attachBridgeResolver(managed: () => Promise<number>, resolveBridge: BridgePortResolver): () => Promise<number> {
  attachedBridgeResolvers.set(managed, resolveBridge);
  return managed;
}

const BYPASS = '--proxy-bypass-list=';
const LOOPBACK = ['localhost', '*.localhost', '127.*', '::1'];
/** Schemes whose proxy gets the site's name and looks it up itself. A SOCKS4 proxy gets an address, so this machine must look it up. */
const resolvesRemotely = (server: ProxyServer) => server.kind === 'proxy' && server.scheme !== 'socks4';

/**
 * Chromium's --host-resolver-rules for a proxied profile (#60): hosts that go through a proxy cannot be looked up on
 * this machine, so prefetching or a stray direct socket does not tell the local resolver which sites are visited. The
 * proxy's own name, loopback and the hosts that go straight still resolve. Undefined where some of the profile's hosts
 * need local lookups.
 */
export function localLookupRules(plan: ProxyPlan): string | undefined {
  const straight = resolverGlobs(plan.direct ?? []);
  const excluding = (hosts: string[]) => ['MAP * ~NOTFOUND', ...[...LOOPBACK, ...straight, ...hosts].map(host => `EXCLUDE ${host}`)].join(' , ');
  const own = (server: ProxyServer) => server.kind !== 'proxy' || /^(?:localhost|127\.[\d.]+|\[?::1\]?)$/.test(server.host) ? [] : [server.host.replace(/^\[|\]$/g, '')];
  if (plan.mode === 'pool') return excluding([]);
  if (plan.mode === 'fixed') return resolvesRemotely(plan.server) ? excluding(own(plan.server)) : undefined;
  if (plan.mode !== 'pac') return undefined;
  const rules = plan.rules ?? [], servers = [plan.fallback, ...rules.map(rule => rule.server)];
  if (servers.some(server => server.kind === 'proxy' && server.scheme === 'socks4')) return undefined;
  const direct = rules.filter(rule => rule.server.kind !== 'proxy').flatMap(rule => rule.match).flatMap(chromiumGlobs);
  // Everything is proxied except what a rule sends direct.
  if (resolvesRemotely(plan.fallback)) return direct.includes('*') ? undefined : excluding([...new Set([...servers.flatMap(own), ...direct])]);
  // Everything is direct except what a rule sends to a proxy.
  const proxied = [...new Set(rules.filter(rule => rule.server.kind === 'proxy').flatMap(rule => rule.match).flatMap(chromiumGlobs))];
  return proxied.length ? [...proxied.map(host => `MAP ${host} ~NOTFOUND`), ...[...new Set([...LOOPBACK, ...servers.flatMap(own), ...straight, ...direct])].map(host => `EXCLUDE ${host}`)].join(' , ') : undefined;
}

export async function chromeLaunchOptions(
  config: AppConfig,
  profile: string,
  executablePath: string | undefined,
  managed: () => Promise<number>,
  ensureBridgePort?: BridgePortResolver
) {
  const args = ['--no-first-run', '--no-default-browser-check'];
  let plan: ProxyPlan;
  try { plan = proxyPlan(config, profile); }
  catch (error) { throw new WaymarkError('USAGE', `${error instanceof Error ? error.message : String(error)} (the Chrome driver; the desktop app reads the system proxy itself).`); }
  if (requiresLocalBridge(plan)) {
    const resolveBridge = ensureBridgePort ?? attachedBridgeResolvers.get(managed) ?? ((p, pl) => sharedProxyBridgePool().ensurePort(p, pl));
    args.push(`--proxy-server=http://127.0.0.1:${await resolveBridge(profile, plan)}`);
  } else if (plan.mode === 'direct') args.push('--no-proxy-server');
  else if (plan.mode === 'fixed') args.push(`--proxy-server=${plan.server.scheme}://${plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host}:${plan.server.port}`);
  else if (plan.mode === 'pac') args.push(`--proxy-pac-url=${pacUrl(plan.script)}`);
  else if (plan.mode === 'pool') args.push(`--proxy-server=http://127.0.0.1:${await managed()}`);
  // In a PAC script the list stands in the script.
  if (plan.direct && plan.mode !== 'pac') args.push(`${BYPASS}${bypassList(plan.direct)}`);
  // Match Electron's WebRTC policy. Keep direct-only profiles unchanged. The forced switch also wins over a policy the
  // profile's own preferences or an extension set (#60).
  if (usesProxy(config, profile)) args.push('--webrtc-ip-handling-policy=disable_non_proxied_udp', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
  const resolverRules = localLookupRules(plan);
  if (resolverRules) args.push(`--host-resolver-rules=${resolverRules}`);
  return { executablePath, headless: config.browser.headless, viewport: null, args };
}

/** Chromium reads only the last of several bypass lists; an isolated profile brings one of its own (core/isolationOptions.ts). */
export function oneBypassList(args: string[]): string[] {
  const lists = args.filter(arg => arg.startsWith(BYPASS));
  return lists.length < 2 ? args : [...args.filter(arg => !arg.startsWith(BYPASS)), BYPASS + lists.map(arg => arg.slice(BYPASS.length)).join(';')];
}

type ProfileCookies = (profile: string, op: 'get' | 'set' | 'clear', arg?: unknown) => Promise<unknown>;
export function profileCookieJar(profile: string, cookies?: ProfileCookies): CookieJar {
  if (!cookies) throw new WaymarkError('USAGE', `This Waymark cannot reach the cookies of profile ${profile}.`, { profile });
  const plain = (value: unknown) => typeof value === 'string' ? value : undefined;
  return {
    cookies: async urls => await cookies(profile, 'get', urls === undefined ? undefined : Array.isArray(urls) ? urls : [urls]) as Awaited<ReturnType<CookieJar['cookies']>>,
    addCookies: async list => { await cookies(profile, 'set', list); },
    clearCookies: async (filter = {}) => { await cookies(profile, 'clear', { name: plain(filter.name), domain: plain(filter.domain), path: plain(filter.path) }); }
  };
}

/**
 * What sends the requests Waymark makes itself for a profile, always on that profile's route: the desktop app's network
 * stack (`routed`), whichever browser the profile runs in, or Node's. Node's knows no proxy, so an address that has to
 * go through one is refused there, at every redirect too, instead of being asked from this computer's own address.
 */
export function ownRequests(config: AppConfig, profile: string, routed: typeof fetch | undefined): typeof fetch {
  return routed ?? (async (input, init) => {
    requireUnproxied(config, profile, input instanceof Request ? input.url : String(input));
    return await fetch(input, init);
  });
}

function requireUnproxied(config: AppConfig, profile: string, address: string): void {
  const route = routeFor(config, profile, address);
  if (route.server.kind !== 'proxy' && route.server.kind !== 'pool') return;
  const info = describeRoute(route);
  throw new WaymarkError('USAGE', `${address} goes through ${info.proxy} (${info.via}) in profile ${profile}; with the Chrome driver Waymark's own requests cannot use a proxy. Use the desktop app, or read the page in a tab.`, { profile, ...info });
}
