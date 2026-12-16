import { app, session, type Session } from 'electron';
import type { AppConfig } from '../types.js';
import { noteCookieRestore } from '../browser/Cookies.js';
import type { ExternalNavigation } from './external-protocol.js';
import { profileFetch } from './netFetch.js';
import { profileCookieOps } from './profileCookies.js';
import { keepCookies, restoreSessionCookies } from './sessionCookies.js';
import { uiSession } from './uiSession.js';
import {
  DEFAULT_PROFILE,
  needsProxyLogin,
  pacUrl,
  profileDataDir,
  profileSettings,
  proxyCredentials,
  proxyPlan,
} from '../profiles.js';

export interface ProfileSessionEntry {
  session: Session;
  ready: Promise<void>;
}

export interface SessionManagerDeps {
  config: AppConfig;
  externalOfTab: (webContentsId: number) => ExternalNavigation | undefined;
}

/**
 * Manages Electron per-profile sessions, proxy application, proxy auth challenges, and network session resets
 * across OS sleep/resume or Wi-Fi changes.
 */
export class SessionProxyManager {
  private readonly profileSessions = new Map<string, ProfileSessionEntry>();
  private readonly anonymous = new Map<string, Promise<Session>>();
  private credentials: Map<string, { username: string; password: string }>;
  private readonly proxyAsks = new Map<string, number[]>();
  private systemProxyAnswer?: string;
  readonly profileCookies: ReturnType<typeof profileCookieOps>;
  readonly netFetchFor: (profile: string) => typeof fetch;
  readonly netFetch: typeof fetch;

  constructor(private readonly deps: SessionManagerDeps) {
    this.credentials = proxyCredentials(deps.config);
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
    const plan = proxyPlan(this.deps.config, profile, this.systemProxyAnswer);
    if (plan.mode === 'system') await store.setProxy({ mode: 'system' });
    else if (plan.mode === 'direct') await store.setProxy({ mode: 'direct' });
    else if (plan.mode === 'fixed') {
      const host = plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host;
      await store.setProxy({ mode: 'fixed_servers', proxyRules: `${plan.server.scheme}://${host}:${plan.server.port}` });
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
    })();
    await entry.ready;
  }

  private async prepareSession(store: Session, profile: string): Promise<void> {
    store.setPermissionRequestHandler((contents, permission, callback, details) => {
      if (permission !== 'openExternal') { callback(true); return; }
      const url = 'externalURL' in details ? details.externalURL : undefined;
      callback(Boolean(contents && url && this.deps.externalOfTab(contents.id)?.consume(url, u => app.getApplicationNameForProtocol(u))));
    });
    await this.applyProxy(store, profile);
    if (this.deps.config.browser.persistSessionCookies !== false) {
      await restoreSessionCookies(this.deps.config, store.cookies, profile).catch(() => undefined);
      keepCookies(this.deps.config, store.cookies, profile);
    } else {
      noteCookieRestore({ restored: 0, snapshot: 'disabled' }, undefined, profile);
    }
  }

  profileSession(profile: string): ProfileSessionEntry {
    const known = this.profileSessions.get(profile);
    if (known) return known;
    if (!profileSettings(this.deps.config).profiles.has(profile)) throw new Error(`Unknown profile ${profile}`);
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

  install(): void {
    app.on('login', (event, _contents, _details, authInfo, callback) => {
      const answer = this.proxyLogin(authInfo);
      if (!answer) return;
      event.preventDefault();
      callback(answer.username, answer.password);
    });
  }
}
