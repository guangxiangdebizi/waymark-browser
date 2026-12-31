import { app, session, type Session, type WebContents } from 'electron';
import type { AppConfig } from '../types.js';
import { noteCookieRestore } from '../browser/Cookies.js';
import { localLookupRules } from '../browser/network/ProfileTransport.js';
import { sharedProxyBridgePool } from '../browser/network/ProxyBridge.js';
import { useSystemProxy } from '../browser/network/systemProxy.js';
import { bypassList } from '../core/hostPatterns.js';
import { authorizeOwnPages, guardLoopback, keepOffNetwork } from './accessHooks.js';
import { SitePermissions } from '../core/sitePermissions.js';
import type { ExternalNavigation } from './external-protocol.js';
import { profileFetch } from './netFetch.js';
import { PersonaApplier, uiSession } from './personaApplier.js';
import { guardPermissions, type PermissionGuardDeps } from './sitePermissions.js';
import { profileCookieOps } from './profileCookies.js';
import { resolveDesktopEffectiveEngine, resolveDesktopUsesElectron } from './profileRouter.js';
import { keepCookies, restoreSessionCookies } from './sessionCookies.js';
import { SessionNames } from './sessionNames.js';
import { prepareIdentityMode } from '../browser/persona/IdentityResolver.js';
import { findEngineExecutable } from '../browser/engine/ExternalEngines.js';
import {
  DEFAULT_PROFILE,
  pacUrl,
  prepareProfileEngineMode,
  profileDataDir,
  profileSettings,
  proxyPlan,
  requiresLocalBridge,
  resolveEnginePolicy,
  type ConcreteEngine,
  type ProxyPlan,
} from '../profiles.js';

/** A session that belongs to no account reaches this computer only, and has no name looked up. */
const NO_NAMES = localLookupRules({ mode: 'pool', selector: 'none' });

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
  /** A site of a tab wants something of this computer: a person's word, on the tab. */
  askPermission: PermissionGuardDeps['ask'];
  /** Takes the files the session's tabs receive (tabDownloads.ts). */
  watchDownloads?: (store: Session) => void;
  findExecutable?: typeof findEngineExecutable;
  audit: (event: { action: string; status: 'info' | 'warning' | 'failure'; detail?: Record<string, unknown> }) => void;
}

/**
 * Manages Electron per-profile sessions, proxy application, and network session resets across OS sleep/resume or Wi-Fi
 * changes (issues #15, #16).
 */
export class SessionProxyManager {
  private readonly profileSessions = new Map<string, ProfileSessionEntry>();
  private readonly anonymous = new Map<string, Promise<Session>>();
  private readonly personaApplier: PersonaApplier;
  private readonly names: SessionNames;
  private prepared: Promise<void> = Promise.resolve();
  private system?: Session;
  private systemProxyAnswer?: string;
  readonly profileCookies: ReturnType<typeof profileCookieOps>;
  readonly netFetchFor: (profile: string) => typeof fetch;
  readonly netFetch: typeof fetch;

  constructor(private readonly deps: SessionManagerDeps) {
    this.personaApplier = new PersonaApplier({
      config: deps.config,
      profileOfSession: store => [...this.profileSessions].find(([, entry]) => entry.session === store)?.[0],
      usesElectron: profile => this.usesElectron(profile),
      poolRegion: deps.selectedPoolRegion,
      poolNode: deps.selectedPoolNode,
      audit: deps.audit,
    });
    this.names = new SessionNames(deps.config.browser.memory?.networkServiceInProcess !== false);
    const getSession = (profile: string) => this.openProfile(profile);
    this.profileCookies = profileCookieOps(getSession);
    this.netFetchFor = profileFetch(getSession, async (profile, make) => {
      const store = await this.open(this.rulesFor(profile), make);
      await this.applyProxy(store, profile, `window ${profile}, signed out`);
      return store;
    }, this.anonymous);
    this.netFetch = this.netFetchFor(DEFAULT_PROFILE);
  }

  async resolveSystemProxy(): Promise<void> {
    await this.prepared;
    const settings = profileSettings(this.deps.config);
    if (settings.rules.length && settings.fallback.kind === 'system') this.systemProxyAnswer = await this.systemProxyFor('https://www.example.com/').catch(() => 'DIRECT');
  }

  /** A session of its own that nothing ever sets or loads in, so what it answers is the system's proxy as Chromium reads it. */
  private async systemProxyFor(url: string): Promise<string> {
    await this.prepared;
    this.system ??= await this.open(undefined, () => session.fromPartition('waymark-system-proxy'));
    return await this.system.resolveProxy(url);
  }

  private async open(rules: string | undefined, make: () => Session): Promise<Session> {
    while (this.names.busy) await this.names.busy;
    return this.names.begin(rules, make);
  }

  private rulesFor(profile: string): string | undefined {
    try { return localLookupRules(proxyPlan(this.deps.config, profile, this.systemProxyAnswer ?? 'DIRECT')); } catch { return undefined; /* applyProxy says what is wrong with it */ }
  }

  /** The default session is that of the default profile, or nobody's when that one has a browser of its own. */
  private rulesOfFirst(): string | undefined { return this.usesElectron(DEFAULT_PROFILE) ? this.rulesFor(DEFAULT_PROFILE) : NO_NAMES; }

  /**
   * What needs the bridge in Chrome needs it here as well: a session has no setting for "as the system says, but not for
   * these", and it asks for the name and password of a proxy by host and port alone. Two accounts that rent their exits
   * from one gateway have both in common, and one of them left through the exit of the other. And a session that began
   * for another route has the rules for names of that one (sessionNames.ts): the bridge looks up what it may not.
   */
  async applyProxy(store: Session, profile: string, owner = `window ${profile}`): Promise<void> {
    const plan = proxyPlan(this.deps.config, profile, this.systemProxyAnswer), around = plan.direct ? { proxyBypassRules: bypassList(plan.direct) } : {};
    const bridge = sharedProxyBridgePool(), kept = await this.names.of(store), wanted = localLookupRules(plan);
    if (kept !== undefined && kept !== wanted) {
      if (plan.mode === 'fixed' && plan.server.scheme === 'socks4') throw new Error(`A SOCKS4 proxy needs the names of sites looked up on this computer, which profile ${profile} no longer does since it had another route. Use SOCKS5, or start Waymark again.`);
      const through: ProxyPlan = plan.mode === 'pool' ? { mode: 'fixed', server: { kind: 'proxy', scheme: 'http', host: '127.0.0.1', port: await this.deps.endpointForProfile(profile) }, ...(plan.direct ? { direct: plan.direct } : {}) } : plan;
      await store.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${await bridge.ensurePort(owner, through)}` });
      return;
    }
    if (requiresLocalBridge(plan)) { await store.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${await bridge.ensurePort(owner, plan)}`, ...around }); return; }
    if (plan.mode === 'system') await store.setProxy({ mode: 'system' });
    else if (plan.mode === 'direct') await store.setProxy({ mode: 'direct' });
    else if (plan.mode === 'fixed') {
      const host = plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host;
      await store.setProxy({ mode: 'fixed_servers', proxyRules: `${plan.server.scheme}://${host}:${plan.server.port}`, ...around });
    } else if (plan.mode === 'pool') {
      await store.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${await this.deps.endpointForProfile(profile)}`, ...around });
    } else if (plan.mode === 'pac') {
      await store.setProxy({ mode: 'pac_script', pacScript: pacUrl(plan.script) });
    }
    await bridge.closeProfile(owner);
  }

  /** Says what of the new route waits for the next start of Waymark. */
  async reconfigure(name: string): Promise<string | undefined> {
    const twin = this.anonymous.get(name);
    this.anonymous.delete(name);
    if (twin) await (await twin).closeAllConnections();
    const entry = this.profileSessions.get(name);
    if (!entry) return undefined;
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
    return this.usesElectron(name) && this.rulesFor(name) && await this.names.of(store) === undefined
      ? `Pages of ${name} leave through the new route now. Its session in the window began without a proxy, so until Waymark starts again names that a page only hints at can still be looked up on this computer.` : undefined;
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
    guardPermissions(store, {
      answers: new SitePermissions(profileDataDir(this.deps.config, profile)),
      ask: this.deps.askPermission,
      external: (contents, url) => Boolean(contents && url && this.deps.externalOfTab(contents.id)?.consume(url, u => app.getApplicationNameForProtocol(u))),
      decided: ({ allowed, ...detail }) => this.deps.audit({ action: 'site.permission', status: allowed ? 'info' : 'warning', detail: { profile, ...detail, allowed } })
    });
    guardLoopback(store, this.deps.config, tab => this.personaApplier.ready(tab));
    this.deps.watchDownloads?.(store);
    await this.applyProxy(store, profile);
    if (this.usesElectron(profile)) {
      await this.personaApplier.prepareSession(store, profile);
      if (this.deps.config.browser.persistSessionCookies !== false) await restoreSessionCookies(this.deps.config, store.cookies, profile).catch(() => undefined);
      else noteCookieRestore({ restored: 0, snapshot: 'disabled' }, undefined, profile);
      keepCookies(this.deps.config, store.cookies, profile);
    }
  }

  /** For whoever can wait: sessions begin one after the other (sessionNames.ts). */
  async openProfile(profile: string): Promise<ProfileSessionEntry> {
    await this.prepared;
    while (this.names.busy && !this.profileSessions.has(profile)) await this.names.busy;
    return this.profileSession(profile);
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
    // The default one is there since the start (prepare). To begin it once more would hand its rules to whichever session begins now.
    const store = profile === DEFAULT_PROFILE ? session.defaultSession : this.names.begin(this.rulesFor(profile), () => session.fromPath(profileDataDir(this.deps.config, profile)));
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
    this.names.first(this.rulesOfFirst());
    this.prepared = this.prepare();
    useSystemProxy(url => this.systemProxyFor(url));
  }

  /** The sessions that belong to no account: they reach this computer, and nothing else whatever asks for it. */
  private async prepare(): Promise<void> {
    await app.whenReady();
    const { server } = this.deps.config;
    this.names.begin(this.rulesOfFirst(), () => session.defaultSession);
    if (!this.usesElectron(DEFAULT_PROFILE)) await session.defaultSession.setProxy({ mode: 'direct' });
    const ui = await this.open(localLookupRules({ mode: 'pool', selector: 'none', direct: [server.host] }), uiSession);
    authorizeOwnPages(ui, server);
    keepOffNetwork(ui, server);
    await Promise.all([ui.setProxy({ mode: 'direct' }), this.names.of(ui)]);
  }

  personaReady(contents: WebContents): Promise<void> { return this.personaApplier.ready(contents); }
  personaFollows(contents: WebContents, opener: WebContents): void { this.personaApplier.follow(contents, opener); }
  deviceMetrics(contents: WebContents) { return this.personaApplier.deviceMetrics(contents); }
  workerIdentity(contents: WebContents) { return this.personaApplier.workerIdentity(contents); }
  restorePlace(contents: WebContents): void { this.personaApplier.restorePlace(contents); }
  personaInUse(contents: WebContents): void { this.personaApplier.inUse(contents); }
  reapplyMetrics(contents: WebContents): Promise<void> { return this.personaApplier.reapplyMetrics(contents); }
}
