import { app, session, type Session, type WebContents } from 'electron';
import type { AppConfig } from '../types.js';
import { noteCookieRestore } from '../browser/Cookies.js';
import { sharedProxyBridgePool } from '../browser/network/ProxyBridge.js';
import { useSystemProxy } from '../browser/network/systemProxy.js';
import { bypassList } from '../core/hostPatterns.js';
import { authorizeOwnPages, guardLoopback } from './accessHooks.js';
import type { ExternalNavigation } from './external-protocol.js';
import { profileFetch } from './netFetch.js';
import { PersonaApplier, uiSession } from './personaApplier.js';
import { profileCookieOps } from './profileCookies.js';
import { resolveDesktopEffectiveEngine, resolveDesktopUsesElectron } from './profileRouter.js';
import { keepCookies, restoreSessionCookies } from './sessionCookies.js';
import { prepareIdentityMode } from '../browser/persona/IdentityResolver.js';
import { findEngineExecutable } from '../browser/engine/ExternalEngines.js';
import {
  DEFAULT_PROFILE,
  needsProxyLogin,
  pacUrl,
  prepareProfileEngineMode,
  profileDataDir,
  profileSettings,
  proxyCredentials,
  proxyPlan,
  resolveEnginePolicy,
  type ConcreteEngine,
} from '../profiles.js';

export interface ProfileSessionEntry {
  session: Session;
  ready: Promise<void>;
}

export interface SessionManagerDeps {
  config: AppConfig;
  endpointForProfile: (profile: string) => Promise<number>;
  selectedPoolRegion: (profile: string) => string | undefined;
  selectedPoolNode?: (profile: string) => string | undefined;
  externalOfTab: (webContentsId: number) => ExternalNavigation | undefined;
  /** Takes the files the session's tabs receive (tabDownloads.ts). */
  watchDownloads?: (store: Session) => void;
  findExecutable?: typeof findEngineExecutable;
  audit: (event: { action: string; status: 'info' | 'warning' | 'failure'; detail?: Record<string, unknown> }) => void;
}

/**
 * Manages Electron per-profile sessions, proxy application, proxy auth challenges, and network session resets
 * across OS sleep/resume or Wi-Fi changes (issues #15, #16).
 */
export class SessionProxyManager {
  private readonly profileSessions = new Map<string, ProfileSessionEntry>();
  private readonly anonymous = new Map<string, Promise<Session>>();
  private credentials: Map<string, { username: string; password: string }>;
  private readonly proxyAsks = new Map<string, number[]>();
  private readonly personaApplier: PersonaApplier;
  private systemProxyAnswer?: string;
  readonly profileCookies: ReturnType<typeof profileCookieOps>;
  readonly netFetchFor: (profile: string) => typeof fetch;
  readonly netFetch: typeof fetch;

  constructor(private readonly deps: SessionManagerDeps) {
    this.credentials = proxyCredentials(deps.config);
    this.personaApplier = new PersonaApplier({
      config: deps.config,
      profileOfSession: store => [...this.profileSessions].find(([, entry]) => entry.session === store)?.[0],
      usesElectron: profile => this.usesElectron(profile),
      poolRegion: deps.selectedPoolRegion,
      poolNode: deps.selectedPoolNode,
      proxyLogin: info => this.proxyLogin(info),
      audit: deps.audit,
    });
    const getSession = (profile: string) => this.profileSession(profile);
    const apply = (store: Session, profile: string) => this.applyProxy(store, profile);
    this.profileCookies = profileCookieOps(getSession);
    this.netFetchFor = profileFetch(getSession, apply, p => needsProxyLogin(deps.config, p), info => this.proxyLogin(info), this.anonymous);
    this.netFetch = this.netFetchFor(DEFAULT_PROFILE);
  }

  private proxyLogin(authInfo: { isProxy: boolean; host: string; port: number }): { username: string; password: string } | undefined {
    if (!authInfo.isProxy) return undefined;
    const key = `${authInfo.host.toLowerCase().replace(/^\[|\]$/g, '')}:${authInfo.port}`;
    const found = this.credentials.get(key);
    if (!found) return undefined;
    const now = Date.now();
    const recent = (this.proxyAsks.get(key) ?? []).filter(at => now - at < 30_000);
    recent.push(now);
    this.proxyAsks.set(key, recent);
    return recent.length > 3 ? undefined : found;
  }

  async resolveSystemProxy(): Promise<void> {
    const settings = profileSettings(this.deps.config);
    if (settings.rules.length && settings.fallback.kind === 'system') {
      this.systemProxyAnswer = await session.defaultSession.resolveProxy('https://www.example.com/').catch(() => 'DIRECT');
    }
  }

  async applyProxy(store: Session, profile: string): Promise<void> {
    const plan = proxyPlan(this.deps.config, profile, this.systemProxyAnswer), around = plan.direct ? { proxyBypassRules: bypassList(plan.direct) } : {};
    // "As the system says, but not for these" is no setting a session has, so the bridge asks the system for each connection.
    if (plan.mode === 'system' && plan.direct) await store.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${await sharedProxyBridgePool().ensurePort(`window ${profile}`, plan)}`, ...around });
    else if (plan.mode === 'system') await store.setProxy({ mode: 'system' });
    else if (plan.mode === 'direct') await store.setProxy({ mode: 'direct' });
    else if (plan.mode === 'fixed') {
      const host = plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host;
      await store.setProxy({ mode: 'fixed_servers', proxyRules: `${plan.server.scheme}://${host}:${plan.server.port}`, ...around });
    } else if (plan.mode === 'pool') {
      await store.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${await this.deps.endpointForProfile(profile)}`, ...around });
    } else if (plan.mode === 'pac') {
      await store.setProxy({ mode: 'pac_script', pacScript: pacUrl(plan.script) });
    }
  }

  async reconfigure(name: string): Promise<void> {
    this.credentials = proxyCredentials(this.deps.config);
    const twin = this.anonymous.get(name);
    this.anonymous.delete(name);
    if (twin) await (await twin).closeAllConnections();
    const entry = this.profileSessions.get(name);
    if (!entry) return;
    const previous = entry.ready;
    const store = entry.session;
    entry.ready = (async () => {
      await previous.catch(() => undefined);
      await this.applyProxy(store, name);
      await store.closeAllConnections();
      await store.clearAuthCache();
      if (this.usesElectron(name)) {
        this.personaApplier.reset(name);
        await this.personaApplier.prepareSession(store, name);
      } else {
        this.personaApplier.reset(name);
      }
    })();
    await entry.ready;
  }

  /** Resolve the concrete engine a profile will use on this host (`chrome -> edge -> chromium -> electron`). */
  effectiveEngine(profile: string): ConcreteEngine {
    return resolveDesktopEffectiveEngine(this.deps.config, profile, this.deps.findExecutable ?? findEngineExecutable);
  }

  /** Whether this profile actually needs an Electron persona session (false when `auto` resolves to Chrome/Edge/Chromium). */
  usesElectron(profile: string): boolean {
    return resolveDesktopUsesElectron(this.deps.config, profile, this.deps.findExecutable ?? findEngineExecutable);
  }

  hasProfileSession(profile: string): boolean { return this.profileSessions.has(profile); }

  private async prepareSession(store: Session, profile: string): Promise<void> {
    store.setPermissionRequestHandler((contents, permission, callback, details) => {
      if (permission !== 'openExternal') { callback(true); return; }
      const url = 'externalURL' in details ? details.externalURL : undefined;
      callback(Boolean(contents && url && this.deps.externalOfTab(contents.id)?.consume(url, u => app.getApplicationNameForProtocol(u))));
    });
    guardLoopback(store, this.deps.config);
    this.deps.watchDownloads?.(store);
    await this.applyProxy(store, profile);
    if (this.usesElectron(profile)) {
      await this.personaApplier.prepareSession(store, profile);
      if (this.deps.config.browser.persistSessionCookies !== false) await restoreSessionCookies(this.deps.config, store.cookies, profile).catch(() => undefined);
      else noteCookieRestore({ restored: 0, snapshot: 'disabled' }, undefined, profile);
      keepCookies(this.deps.config, store.cookies, profile);
    }
  }

  profileSession(profile: string): ProfileSessionEntry {
    const known = this.profileSessions.get(profile);
    if (known) return known;
    if (!profileSettings(this.deps.config).profiles.has(profile)) throw new Error(`Unknown profile ${profile}`);
    prepareProfileEngineMode(this.deps.config, profile);
    // Decide identity mode from what the folder held before Electron/Chromium touches Cookies on disk (#41).
    if (profile !== DEFAULT_PROFILE && this.usesElectron(profile)) {
      prepareIdentityMode(this.deps.config, profile);
    }
    const store = profile === DEFAULT_PROFILE
      ? session.defaultSession
      : session.fromPath(profileDataDir(this.deps.config, profile));
    const ready = this.prepareSession(store, profile).catch(err => {
      if (this.profileSessions.get(profile)?.ready === ready) this.profileSessions.delete(profile);
      throw err;
    });
    const entry: ProfileSessionEntry = { session: store, ready };
    this.profileSessions.set(profile, entry);
    return entry;
  }

  /**
   * After a sleep the pooled sockets are dead without knowing it, so they go. After a network change Chromium has dropped
   * the affected ones itself; closing all of them would also cut downloads that still run over the other interface.
   */
  async resetNetworkSessions(mode: 'resume' | 'network_change'): Promise<void> {
    this.proxyAsks.clear();
    await this.resolveSystemProxy();
    await Promise.allSettled([...this.profileSessions.entries()].map(async ([profile, entry]) => {
      await this.applyProxy(entry.session, profile).catch(() => undefined);
      if (mode === 'resume') await entry.session.closeAllConnections().catch(() => undefined);
      await entry.session.clearHostResolverCache?.().catch?.(() => undefined);
    }));
    if (mode === 'resume') await uiSession().closeAllConnections().catch(() => undefined);
  }

  closeProfileConnections(profile: string): void {
    void this.profileSessions.get(profile)?.session.closeAllConnections().catch(() => undefined);
  }

  install(): void {
    // Lock engine-mode.json before app.whenReady() so Electron shell caches can never self-pollute a fresh install (#90).
    prepareProfileEngineMode(this.deps.config, DEFAULT_PROFILE);
    if (this.usesElectron(DEFAULT_PROFILE)) prepareIdentityMode(this.deps.config, DEFAULT_PROFILE);
    this.personaApplier.install();
    void app.whenReady().then(() => authorizeOwnPages(uiSession(), this.deps.config.server));
    // A session of its own that nothing ever sets, so what it answers is the system's proxy as Chromium reads it.
    useSystemProxy(async url => { await app.whenReady(); return await session.fromPartition('waymark-system-proxy').resolveProxy(url); });
    app.on('login', (event, _contents, _details, authInfo, callback) => {
      const answer = this.proxyLogin(authInfo);
      if (!answer) return;
      event.preventDefault();
      callback(answer.username, answer.password);
    });
  }

  personaReady(contents: WebContents): Promise<void> { return this.personaApplier.ready(contents); }
  deviceMetrics(contents: WebContents) { return this.personaApplier.deviceMetrics(contents); }
  reapplyMetrics(contents: WebContents): Promise<void> { return this.personaApplier.reapplyMetrics(contents); }
}
