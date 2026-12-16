import type { AppConfig } from '../../types.js';
import { WaymarkError } from '../../errors.js';
import { describeRoute, needsProxyLogin, pacUrl, PROXY_ERRORS, proxyPlan, routeFor, usesProxy } from '../../profiles.js';
import type { CookieJar } from '../AuthProbe.js';

export async function chromeLaunchOptions(config: AppConfig, profile: string, executablePath: string | undefined) {
  const args = ['--no-first-run', '--no-default-browser-check'];
  let plan;
  try { plan = proxyPlan(config, profile); }
  catch (error) { throw new WaymarkError('USAGE', `${error instanceof Error ? error.message : String(error)} (the Chrome driver; the desktop app reads the system proxy itself).`); }
  if (needsProxyLogin(config, profile)) throw new WaymarkError('USAGE', `Profile ${profile}: proxies with a user name and password work in the desktop app only; the Chrome driver cannot answer them without also answering sites.`, { profile });
  if (plan.mode === 'direct') args.push('--no-proxy-server');
  else if (plan.mode === 'fixed') args.push(`--proxy-server=${plan.server.scheme}://${plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host}:${plan.server.port}`);
  else if (plan.mode === 'pac') args.push(`--proxy-pac-url=${pacUrl(plan.script)}`);
  // Match Electron's WebRTC policy. Keep direct-only profiles unchanged.
  if (usesProxy(config, profile)) args.push('--webrtc-ip-handling-policy=disable_non_proxied_udp');
  return { executablePath, headless: config.browser.headless, viewport: null, args };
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

/** The standalone browser's Node fetch does not use the profile's Chromium network stack. */
export function requireUnproxied(config: AppConfig, profile: string, address: string): void {
  const route = routeFor(config, profile, address);
  if (route.server.kind !== 'proxy') return;
  const info = describeRoute(route);
  throw new WaymarkError('USAGE', `${address} goes through ${info.proxy} (${info.via}) in profile ${profile}; with the Chrome driver Waymark's own requests cannot use a proxy. Use the desktop app, or read the page in a tab.`, { profile, ...info });
}

export async function failedProxyRoute(config: AppConfig, profileOf: () => Promise<string>, address: string | undefined, error: string) {
  if (!address || !PROXY_ERRORS.test(error)) return undefined;
  const profile = await profileOf();
  const route = describeRoute(routeFor(config, profile, address));
  return { profile, ...route, hint: `The proxy failed, not necessarily the site: ${route.proxy} (${route.via}, profile ${profile}). Check that the proxy runs and accepts this address, or change the proxy settings (docs/proxy.md).` };
}
