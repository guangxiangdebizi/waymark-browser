import type { BrowserContext, Page } from 'playwright-core';
import type { AppConfig } from '../../core/options.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { DEFAULT_PROFILE, profileDataDir, type ConcreteEngine } from '../../profiles.js';
import type { CookieJar, JarCookie } from '../AuthProbe.js';
import { toPlaywright } from '../Cookies.js';
import { restoreCookies } from '../hygiene/parkedCookies.js';
import { profileCookieJar } from '../network/ProfileTransport.js';
import { readSnapshot } from '../sessionSnapshot.js';

export interface CookieJarRuntimeLike {
  readonly config: AppConfig;
  readonly tabOwnership: object;
  readonly helperPages: WeakSet<Page>;
  readonly driver?: {
    context: BrowserContext;
    profiles?: {
      cookies(profile: string, op: 'get' | 'set' | 'clear', arg?: unknown): Promise<unknown>;
    };
  };
  readonly externalEngines: {
    chooseExternal(profile: string, url: string | undefined, hasDesktopShell: boolean): Exclude<ConcreteEngine, 'electron'> | undefined;
    contextIfOpen(profile: string): BrowserContext | undefined;
    openPage(profile: string, engine: Exclude<ConcreteEngine, 'electron'>, registerPage: (page: Page) => void, url?: string): Promise<Page>;
    activeState?(profile: string): { running: boolean; openTabs: number; engine?: Exclude<ConcreteEngine, 'electron'> };
    closeProfile(profile?: string): Promise<void>;
  };
  readonly ops: {
    contextFor(profile: string): Promise<BrowserContext>;
    register(page: Page, keep?: number): number;
  };
}

const runtimeStates = new WeakMap<object, unknown>();

/** Register a RuntimeState instance by its public `tabOwnership` map so adapters/entry layers can look it up safely. */
export function registerRuntimeState<T extends { tabOwnership: object }>(state: T): void {
  runtimeStates.set(state.tabOwnership, state);
}

/** Look up the RuntimeState backing a BrowserRuntime without widening BrowserRuntime's public class surface. */
export function runtimeStateOf<T = CookieJarRuntimeLike>(runtime: { tabOwnership?: object } | undefined): T | undefined {
  return runtime?.tabOwnership ? runtimeStates.get(runtime.tabOwnership) as T | undefined : undefined;
}

/** Return the external engine a profile resolves to (or undefined when it runs in Electron / server built-in Chromium). */
export function profileExternalEngine(
  s: Pick<CookieJarRuntimeLike, 'driver' | 'externalEngines'>,
  profile: string
): Exclude<ConcreteEngine, 'electron'> | undefined {
  try {
    return s.externalEngines.chooseExternal(profile, undefined, Boolean(s.driver));
  } catch {
    return undefined;
  }
}

async function ensureExternalContext(
  s: CookieJarRuntimeLike,
  profile: string,
  engine: Exclude<ConcreteEngine, 'electron'>
): Promise<BrowserContext> {
  const open = s.externalEngines.contextIfOpen(profile);
  if (open) return open;
  const page = await s.externalEngines.openPage(profile, engine, p => { s.ops.register(p); });
  s.helperPages.add(page);
  await restoreCookies(s.config, profile, page.context());
  return page.context();
}

/**
 * Engine-aware profile CookieJar routing (#90 dark pit 5):
 * - Never hardcode `default` to Electron's `s.context` when `default` runs in external Chrome/Edge.
 * - Prefer an already-open external engine context; otherwise route by the profile's resolved engine.
 */
export async function resolveProfileCookieJar(s: CookieJarRuntimeLike, profile: string): Promise<CookieJar> {
  const openExternal = s.externalEngines.contextIfOpen(profile);
  if (openExternal) return openExternal;
  const external = profileExternalEngine(s, profile);
  if (external) return await ensureExternalContext(s, profile, external);
  if (profile === DEFAULT_PROFILE || !s.driver) {
    const context = await s.ops.contextFor(profile);
    await restoreCookies(s.config, profile, context);
    return context;
  }
  return profileCookieJar(profile, s.driver.profiles?.cookies);
}

function isLoopbackDomain(domain: string): boolean {
  const host = domain.toLowerCase().replace(/^\./, '').replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
}

function readSessionCookieSnapshot(config: AppConfig, dir: string): JarCookie[] {
  try {
    return (readSnapshot(secretsOf(config), dir)?.cookies ?? [])
      .filter(cookie => cookie && typeof cookie.name === 'string' && cookie.name && typeof cookie.domain === 'string' && cookie.domain)
      .map(toPlaywright);
  } catch {
    return [];
  }
}

/**
 * Read cookies stored in the legacy Electron profile store (never touching external Chrome) for migration preview/import (#90).
 */
export async function readElectronProfileCookies(
  s: Pick<CookieJarRuntimeLike, 'config' | 'driver'>,
  profile: string
): Promise<JarCookie[]> {
  let list: JarCookie[] = [];
  if (s.driver?.profiles?.cookies) {
    const raw = await s.driver.profiles.cookies(profile, 'get').catch(() => []);
    if (Array.isArray(raw)) list = raw as JarCookie[];
  } else if (profile === DEFAULT_PROFILE && s.driver?.context) {
    list = await s.driver.context.cookies().catch(() => []);
  }
  if (!list.length) {
    const dir = profileDataDir(s.config, profile);
    list = readSessionCookieSnapshot(s.config, dir);
  }
  return list.filter(cookie => cookie?.name && cookie.domain && !isLoopbackDomain(cookie.domain));
}
