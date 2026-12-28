import { mkdirSync } from 'node:fs';
import { geckoCachePrefs } from './cacheLimits.js';
import { errors, firefox, type Browser, type BrowserContext } from 'playwright-core';
import { parseEngineVersion } from '../../core/engineProvider.js';
import { WaymarkError } from '../../errors.js';
import { isolationOf, proxyPlan, requiresLocalBridge, usesProxy, type ProxyPlan } from '../../profiles.js';
import { geckoPrefsFor } from '../../core/isolationOptions.js';
import type { AppConfig } from '../../types.js';
import { openRefWorld } from '../perception/refWorld.js';
import type { DevicePersona } from '../persona/PersonaCatalog.js';
import { buildPersonaInitScript, ownsGeo } from '../persona/PersonaInjector.js';
import { engineRegistry } from './EngineProviderRegistry.js';

export type NonChromiumEngine = 'camoufox' | 'firefox';

export function findNonChromiumExecutable(kind: NonChromiumEngine, configured?: string): string | undefined {
  return engineRegistry.detect(kind, configured);
}

/**
 * The User-Agent of a Gecko persona, with the installed engine's own major (#99) so the string matches what the engine
 * is. `rv` falls back to 136.0 only when the version could not be read.
 */
export function geckoUserAgent(persona: DevicePersona, version?: string): string {
  const major = parseEngineVersion(version ?? '').major;
  const rv = major ? `${major}.0` : '136.0';
  const osPart = persona.os === 'macOS' ? 'Macintosh; Intel Mac OS X 10.15; rv:' + rv : 'Windows NT 10.0; Win64; x64; rv:' + rv;
  return `Mozilla/5.0 (${osPart}) Gecko/20100101 Firefox/${rv}`;
}

/**
 * WebRTC and prefetched lookups reach the network beside a proxy, so a proxied Gecko profile has neither; a direct one
 * keeps both, like any other Firefox (#60).
 */
const routePrefs = (proxied: boolean): Record<string, boolean> => proxied
  ? { 'media.peerconnection.enabled': false, 'network.dns.disablePrefetch': true, 'network.dns.disablePrefetchFromHTTPS': true, 'network.proxy.socks_remote_dns': true }
  : {};

const hostPrefs = (proxied: boolean) => ({ 'dom.webdriver.enabled': false, 'useAutomationExtension': false, ...routePrefs(proxied), 'browser.startup.homepage': 'about:blank' });

export function buildNonChromiumPrefs(persona: DevicePersona, proxied = true, version?: string): Record<string, string | number | boolean> {
  return {
    'dom.webdriver.enabled': false,
    'useAutomationExtension': false,
    'privacy.resistFingerprinting': false,
    ...routePrefs(proxied),
    ...(ownsGeo(persona) ? { 'intl.accept_languages': persona.geo.languages.join(', ') } : {}),
    'general.useragent.override': geckoUserAgent(persona, version),
    'browser.startup.homepage': 'about:blank'
  };
}

export async function resolveNonChromiumProxy(
  config: AppConfig,
  profile: string,
  kind: NonChromiumEngine,
  deps: {
    managedProxyPort: (profile: string) => Promise<number>;
    ensureBridgePort?: (profile: string, plan: ProxyPlan) => Promise<number>;
  }
): Promise<{ server: string } | undefined> {
  const own = proxyPlan(config, profile);
  // The pool's port goes behind the bridge where some hosts go straight, because only the bridge can tell them apart.
  const plan: ProxyPlan = own.mode === 'pool' && own.direct ? { mode: 'fixed', server: { kind: 'proxy', scheme: 'http', host: '127.0.0.1', port: await deps.managedProxyPort(profile) }, direct: own.direct } : own;
  if (requiresLocalBridge(plan, { nonChromium: true })) {
    if (!deps.ensureBridgePort) {
      throw new WaymarkError('USAGE', `Profile ${profile}: ${kind} requires a local proxy bridge for authenticated or PAC proxy settings.`, { profile, engine: kind });
    }
    return { server: `http://127.0.0.1:${await deps.ensureBridgePort(profile, plan)}` };
  }
  if (plan.mode === 'fixed') {
    const h = plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host;
    return { server: `${plan.server.scheme}://${h}:${plan.server.port}` };
  }
  if (plan.mode === 'pool') {
    return { server: `http://127.0.0.1:${await deps.managedProxyPort(profile)}` };
  }
  return undefined;
}

/** How long a Gecko browser may take to answer. An ordinary Firefox opens and never does. */
const GECKO_ANSWER_MS = 45_000;

/** A launch that ran out of time says which builds can be driven, not only that nothing came back. */
export function geckoLaunchError(error: unknown, kind: NonChromiumEngine, profile: string, executablePath: string): unknown {
  if (!(error instanceof errors.TimeoutError)) return error;
  return new WaymarkError('USAGE', `${executablePath} opened but cannot be driven (profile ${profile}). Waymark drives Camoufox and the Firefox that Playwright ships, not an ordinary Firefox.`, {
    profile, engine: kind, reason: 'engine_not_drivable', hint: 'Run "npx playwright-core install firefox" in the app folder, install Camoufox, or choose chrome, edge or chromium for this profile.'
  });
}

export async function launchNonChromiumInstance(options: {
  kind: NonChromiumEngine;
  profile: string;
  userDir: string;
  config: AppConfig;
  /** The profile's persona; absent when the profile presents the host's own identity (issue #15). */
  persona?: DevicePersona;
  managedProxyPort: (profile: string) => Promise<number>;
  ensureBridgePort?: (profile: string, plan: ProxyPlan) => Promise<number>;
}): Promise<{ browser?: Browser; context: BrowserContext; executablePath: string }> {
  const { kind, profile, userDir, config, persona, managedProxyPort, ensureBridgePort } = options;
  const own = findNonChromiumExecutable(kind, config.browser.executablePath);
  const provider: NonChromiumEngine = own || kind !== 'camoufox' ? kind : 'firefox';
  const exe = own ?? (kind === 'camoufox' ? findNonChromiumExecutable('firefox', config.browser.executablePath) : undefined);
  if (!exe) {
    throw new WaymarkError('USAGE', `Browser engine "${kind}" is not installed on this machine (profile ${profile}).`, { profile, engine: kind });
  }
  mkdirSync(userDir, { recursive: true });
  const version = persona ? (await engineRegistry.probe(provider, exe).catch(() => undefined))?.version : undefined;
  const proxy = await resolveNonChromiumProxy(config, profile, kind, { managedProxyPort, ensureBridgePort });
  // Isolated runs (#155): Gecko turns workers off by preference, and takes the allowed switches as their preferences.
  const isolation = isolationOf(config, profile);
  const isolationPrefs = { ...geckoPrefsFor(isolation.extraArgs), ...(isolation.serviceWorkers === 'block' ? { 'dom.serviceWorkers.enabled': false } : {}) };
  const context = await firefox.launchPersistentContext(userDir, {
    executablePath: exe,
    timeout: GECKO_ANSWER_MS,
    headless: config.browser.headless,
    viewport: { width: 1440, height: 900 },
    ...(persona ? { userAgent: geckoUserAgent(persona, version) } : {}),
    ...(persona && ownsGeo(persona) ? { locale: persona.geo.locale, timezoneId: persona.geo.timezone, ...(persona.geo.coords ? { geolocation: persona.geo.coords } : {}) } : {}),
    ...(proxy ? { proxy } : {}),
    ...(isolation.serviceWorkers === 'block' ? { serviceWorkers: 'block' as const } : {}),
    firefoxUserPrefs: { ...(persona ? buildNonChromiumPrefs(persona, usesProxy(config, profile), version) : hostPrefs(usesProxy(config, profile))), ...geckoCachePrefs(config), ...isolationPrefs }
  }).catch(error => { throw geckoLaunchError(error, kind, profile, exe); });
  await openRefWorld(context);
  if (persona) await context.addInitScript(buildPersonaInitScript(persona));
  return { browser: context.browser() ?? undefined, context, executablePath: exe };
}
