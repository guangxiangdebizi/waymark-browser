import { EngineLeases, type OpenOptions } from './EngineLeases.js';
import { EngineWatch, type UnresponsiveEngine } from './EngineWatch.js';
import type { SlotUse } from './slotsBusy.js';
import { join } from 'node:path';
import { engineStorageKey } from '../../profiles.js';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { hygieneSettings } from '../../core/options.js';
import { keepCachesInLimits } from './cacheLimits.js';
import { acquireUserDataLock } from '../../core/userDataLock.js';
import { WaymarkError } from '../../errors.js';
import { type ConcreteEngine, DEFAULT_PROFILE, directHostsOf, type ProxyPlan, type ProxyServer, profileDataDir, proxyPlan, requiresLocalBridge, resolveEnginePolicy } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { tendSignIns } from '../cookies/engineCookies.js';
import { echoReader, processHostGeo } from '../network/egressGeo.js';
import { idleEcho, type IdleRoute } from '../network/idleEcho.js';
import { attachBridgeResolver } from '../network/ProfileTransport.js';
import { ProxyBridgePool } from '../network/ProxyBridge.js';
import { profileVisible, withoutAccess } from '../../core/auth/access.js';
import { bounded } from '../runtimeHelpers.js';
import { launchIdentity } from '../persona/identityLaunch.js';
import { prepareIdentityMode } from '../persona/IdentityResolver.js';
import { LaunchGate } from './LaunchGate.js';
import { MinimisedWindows } from './minimisedWindow.js';
import { findNonChromiumExecutable, launchNonChromiumInstance } from './NonChromiumEngines.js';
import type { TakenOver } from './handover/adopt.js';
import { adoptedTabs } from './attachedBrowser.js';
import { findChromiumFamilyExecutable, launchStealthChromium, recordApplied } from './stealthChromium.js';
import { AUTO_ENGINE_ORDER } from './providers/builtin.js';

/** What the pool needs to know about a profile's network to align its identity at launch (issue #15). */
export interface EngineIdentityPorts {
  /** fetch() over the profile's own browser session (desktop app), for engines that cannot echo through themselves. */
  sessionFetch?(profile: string): typeof fetch | undefined;
  /** The pool node the profile is routed through. */
  poolRegion?(profile: string): string | undefined;
  /** That node's id, to notice another exit (#144). */
  poolNode?(profile: string): string | undefined;
  /** The profile presents a new device: what was kept of its sessions belongs to the old one. */
  newDevice?(profile: string): void;
  /** What became of a browser that was left open for this profile before Waymark started again (#142). */
  handedOver?(taken: TakenOver): void;
  /** What a profile's browser is used for, for a caller that finds no free one (#223). */
  useOf?(profile: string): Omit<SlotUse, 'profile' | 'engine'>;
  /** This computer was short of time or memory a moment ago. */
  strained?(): boolean;
  /** A browser answers no more and is about to be ended (#224). */
  unresponsive?(engine: UnresponsiveEngine): void;
}

export interface ExternalEngineOptions {
  findExecutable?: typeof findEngineExecutable;
  chromeBreakerTtlMs?: number;
  now?: () => number;
  launchInstance?: (profile: string, engine: Exclude<ConcreteEngine, 'electron'>, registerPage: (page: Page) => void) => Promise<ActiveInstance>;
  onWarning?: (detail: Record<string, unknown>) => void;
}

export interface ActiveExternalProfile {
  profile: string;
  engine: Exclude<ConcreteEngine, 'electron'>;
  context: BrowserContext;
  openTabs: number;
}

export interface ExternalCdpTarget {
  targetId: string;
  type: string;
  url: string;
}

export interface ExternalTargetSnapshot {
  profile: string;
  engine: Exclude<ConcreteEngine, 'electron'>;
  context: BrowserContext;
  pages: Page[];
  targets: ExternalCdpTarget[];
  rttMs?: number;
  closeTarget(targetId: string): Promise<boolean>;
  done(): Promise<void>;
}

const CHROME_BREAKER_TTL_MS = 10 * 60_000;
const BLANK_PROBE_TIMEOUT_MS = 1500;
const TARGETS_MS = 5000;
const CHROME_CRASH_ERROR = /Target crashed|Target closed|Browser closed|Browser has been closed|Session closed|Connection closed|Protocol error.*Target\.createTarget|exited immediately|CDP did not answer/i;

/** One engine's executable, from the engine registry (#99); `configured` applies to the engines that take a path. */
export function findEngineExecutable(kind: 'chrome' | 'edge' | 'chromium' | 'camoufox' | 'firefox', configured?: string): string | undefined {
  if (kind === 'camoufox' || kind === 'firefox') return findNonChromiumExecutable(kind, configured);
  return findChromiumFamilyExecutable(kind, configured);
}

/** What `engine: "auto"` starts (#90): the first installed of Chrome, Edge, Chromium, skipping Chrome while its breaker is open. */
export function autoExternalEngine(find: typeof findEngineExecutable, configured: string | undefined, skipChrome = false): 'chrome' | 'edge' | 'chromium' | undefined {
  return AUTO_ENGINE_ORDER.find(kind => !(skipChrome && kind === 'chrome') && find(kind, kind === 'chromium' ? configured : undefined));
}

export interface ActiveInstance {
  engine: Exclude<ConcreteEngine, 'electron'>;
  profile: string;
  browser?: Browser;
  context: BrowserContext;
  usedInitialBlank: boolean;
  /** Hosts that go around the proxy, as the browser was told when it started. */
  directHosts?: string[];
  close: () => Promise<void>;
}

function envSystemProxy(): string | undefined {
  const raw = (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch { return undefined; }
}

/**
 * Dynamic multi-engine browser pool: lets individual profiles or host rules run in native Google Chrome,
 * Microsoft Edge, or Chromium over a zero-Runtime.enable StealthCdpProxy alongside or instead of Electron.
 */
export class ExternalEnginePool {
  private readonly leases: EngineLeases<ActiveInstance>;
  readonly watch: EngineWatch;
  private readonly proxyBridge = new ProxyBridgePool({ maxActiveConnections: () => this.config.network?.maxBridgeConnections });
  handoverBridge() { return this.proxyBridge; }
  private readonly externalPages = new WeakSet<Page>();
  private readonly pageEngines = new WeakMap<Page, ConcreteEngine>();
  private readonly contextProfiles = new WeakMap<BrowserContext, string>();
  readonly windows = new MinimisedWindows(context => prepareIdentityMode(this.config, this.contextProfiles.get(context) ?? DEFAULT_PROFILE, false).mode === 'persona', () => Boolean(this.config.browser.automationViewport));
  private readonly launchGate = new LaunchGate(() => hygieneSettings(this.config).maxConcurrentLaunches);
  private readonly findExe: typeof findEngineExecutable;
  private readonly chromeBreakerTtlMs: number;
  private readonly now: () => number;
  private chromeCrashStreak = 0;
  private chromeBrokenUntil = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly managedProxyPort: (profile: string) => Promise<number>,
    private readonly onLaunch?: (detail: { driver: string; profile: string; executablePath: string }) => void,
    private readonly identityPorts: EngineIdentityPorts = {},
    private readonly options: ExternalEngineOptions = {}
  ) {
    this.findExe = options.findExecutable ?? findEngineExecutable;
    this.chromeBreakerTtlMs = options.chromeBreakerTtlMs ?? CHROME_BREAKER_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.leases = new EngineLeases<ActiveInstance>(
      () => hygieneSettings(this.config),
      undefined,
      event => { if (event.key.endsWith(':chrome')) this.chromeCrashStreak++; },
      key => {
        const at = key.lastIndexOf(':'), profile = key.slice(0, at);
        return profileVisible(profile) ? { profile, engine: key.slice(at + 1), ...this.identityPorts.useOf?.(profile) } : undefined;
      }
    );
    this.watch = new EngineWatch({
      engines: () => this.leases.active(),
      silentMs: () => hygieneSettings(this.config).browserSilentMs,
      strained: () => this.identityPorts.strained?.() ?? false,
      ending: engine => this.identityPorts.unresponsive?.(engine)
    });
  }

  getLaunchGate(): LaunchGate { return this.launchGate; }
  isChromeCircuitOpen(): boolean { return this.now() < this.chromeBrokenUntil; }

  private fallbackAfterChrome(): Exclude<ConcreteEngine, 'electron'> | undefined {
    return autoExternalEngine(this.findExe, this.config.browser.executablePath, true);
  }

  chooseExternal(profile: string, url: string | undefined, hasDesktopShell: boolean): Exclude<ConcreteEngine, 'electron'> | undefined {
    const policy = resolveEnginePolicy(this.config, profile, url);
    if (policy === 'electron') {
      if (!hasDesktopShell) throw new WaymarkError('USAGE', `Profile ${profile} requests engine "electron", which is only available in desktop mode.`, { profile });
      return undefined;
    }
    if (policy === 'auto') return autoExternalEngine(this.findExe, this.config.browser.executablePath, this.isChromeCircuitOpen());
    if (policy === 'chromium' && !hasDesktopShell && this.config.profiles?.[profile]?.browserMode !== 'kernel') return undefined;
    return policy;
  }

  has(page: Page): boolean { return this.externalPages.has(page); }
  engineOf(page: Page): ConcreteEngine | undefined { return this.pageEngines.get(page); }
  profileOfContext(ctx: BrowserContext): string | undefined { return this.contextProfiles.get(ctx); }

  /** Read-only view of currently running external browser profiles (issue #76). */
  activeProfiles(): ActiveExternalProfile[] {
    const rows: ActiveExternalProfile[] = [];
    for (const inst of this.leases.active()) {
      if (inst.browser && !inst.browser.isConnected()) continue;
      rows.push({
        profile: inst.profile,
        engine: inst.engine,
        context: inst.context,
        openTabs: inst.context.pages().filter(p => !p.isClosed()).length
      });
    }
    return rows;
  }

  /** Live running status and open tab count for a single profile in the external pool. */
  activeState(profile: string): { running: boolean; openTabs: number; engine?: Exclude<ConcreteEngine, 'electron'> } {
    let running = false;
    let openTabs = 0;
    let engine: Exclude<ConcreteEngine, 'electron'> | undefined;
    for (const inst of this.leases.active()) {
      if (inst.profile !== profile || (inst.browser && !inst.browser.isConnected())) continue;
      running = true;
      engine ??= inst.engine;
      openTabs += inst.context.pages().filter(p => !p.isClosed()).length;
    }
    return { running, openTabs, ...(engine ? { engine } : {}) };
  }

  /** Inspect DevTools targets across active Chromium-family external browsers without launching any idle profile. */
  async inspectTargets(): Promise<ExternalTargetSnapshot[]> {
    const snapshots: ExternalTargetSnapshot[] = [];
    for (const inst of this.leases.active()) {
      if (inst.browser && !inst.browser.isConnected()) continue;
      const snap = await this.inspectInstanceTargets(inst);
      if (snap) snapshots.push(snap);
    }
    return snapshots;
  }

  /** Whether the browser of this page still answers. One that does not has been ended when this returns, unless the settings let it hang. */
  answers(page: Page): Promise<boolean> {
    const context = page.context();
    for (const inst of this.leases.active()) if (inst.context === context) return this.watch.verdict(inst);
    return Promise.resolve(true);
  }

  /** Nothing for a browser that is slow to say: health and tidying go on with the others, and the watch asks this one. */
  private async inspectInstanceTargets(inst: ActiveInstance): Promise<ExternalTargetSnapshot | undefined> {
    const asked = this.readTargets(inst);
    return await bounded(asked, TARGETS_MS).catch(() => { void asked.then(late => late?.done(), () => undefined); void this.watch.answers(inst); return undefined; });
  }

  private async readTargets(inst: ActiveInstance): Promise<ExternalTargetSnapshot | undefined> {
    const pages = inst.context.pages().filter(p => !p.isClosed());
    const cdp = await this.openTargetSession(inst, pages);
    if (!cdp) return undefined;
    const sent = performance.now();
    const answer = await cdp.send('Target.getTargets').catch(() => undefined) as { targetInfos?: ExternalCdpTarget[] } | undefined;
    const rttMs = performance.now() - sent;
    if (!answer?.targetInfos) { await cdp.detach().catch(() => undefined); return undefined; }
    return {
      profile: inst.profile,
      engine: inst.engine,
      context: inst.context,
      pages,
      targets: answer.targetInfos,
      rttMs,
      closeTarget: async targetId => Boolean((await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined))?.success),
      done: async () => { await cdp.detach().catch(() => undefined); }
    };
  }

  private async openTargetSession(inst: ActiveInstance, pages: Page[]) {
    if (inst.browser && typeof inst.browser.newBrowserCDPSession === 'function') {
      const session = await inst.browser.newBrowserCDPSession().catch(() => undefined);
      if (session) return session;
    }
    const probe = pages.find(p => !p.isClosed());
    if (!probe || typeof inst.context.newCDPSession !== 'function') return undefined;
    return await inst.context.newCDPSession(probe).catch(() => undefined);
  }

  private createProxyResolver(profile: string, plan: ProxyPlan): (() => Promise<string | undefined>) | undefined {
    if (plan.mode === 'direct') return async () => undefined;
    if (plan.mode === 'system') return async () => envSystemProxy();
    if (plan.mode === 'pool') return async () => `http://127.0.0.1:${await this.managedProxyPort(profile)}`;
    if (plan.mode === 'pac') return async () => `http://127.0.0.1:${await this.proxyBridge.ensurePort(profile, plan)}`;
    if (plan.server.scheme === 'socks4') return undefined;
    if (requiresLocalBridge(plan) || plan.server.scheme === 'socks5' || plan.server.scheme === 'https') {
      return async () => `http://127.0.0.1:${await this.proxyBridge.ensurePort(profile, plan)}`;
    }
    const host = plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host;
    return async () => `http://${host}:${plan.server.port}`;
  }

  /**
   * The path of a profile whose browser is not running, as Node can take it (#79). A managed pool is used only while it
   * already runs (`poolRunning`): asking about an idle profile starts nothing that stays.
   */
  async idleRoute(profile: string, poolRunning: boolean): Promise<IdleRoute | undefined> {
    let plan: ProxyPlan;
    try { plan = proxyPlan(this.config, profile); } catch { return undefined; }
    if (plan.mode === 'direct') return {};
    if (plan.mode === 'pool' && !poolRunning) return undefined;
    return await this.routeOver(profile, plan);
  }

  /** The path over a proxy that no profile has yet, to see where it leaves before one is given it (#137). */
  async pathOver(server: ProxyServer & { kind: 'proxy' }) {
    const route = await this.routeOver(`exit check ${++this.pathChecks}`, { mode: 'fixed', server });
    return route && { read: idleEcho(route), done: route.done };
  }
  private pathChecks = 0;

  private async routeOver(owner: string, plan: ProxyPlan): Promise<IdleRoute | undefined> {
    const proxy = await this.createProxyResolver(owner, plan)?.().catch(() => undefined);
    return proxy ? { proxy, done: async () => { if (!this.contextIfOpen(owner)) await this.proxyBridge.closeProfile(owner).catch(() => undefined); } } : undefined;
  }

  /** The hosts that go around the proxy in a browser that runs; undefined when none runs. */
  directHostsAtStart(profile: string): string[] | undefined {
    for (const inst of this.leases.active()) if (inst.profile === profile) return inst.directHosts;
    return undefined;
  }

  contextIfOpen(profile: string): BrowserContext | undefined {
    for (const inst of this.leases.active()) if (inst.profile === profile && (!inst.browser || inst.browser.isConnected())) return inst.context;
    return undefined;
  }

  async openPage(profile: string, engine: Exclude<ConcreteEngine, 'electron'>, registerPage: (page: Page) => void, url?: string, options: OpenOptions = {}): Promise<Page> {
    const isAuto = resolveEnginePolicy(this.config, profile, url) === 'auto';
    if (engine === 'chrome' && isAuto && this.isChromeCircuitOpen()) {
      const fallback = this.fallbackAfterChrome();
      if (fallback) return this.openEngine(profile, fallback, registerPage, options);
    }
    try {
      const page = await this.openEngine(profile, engine, registerPage, options);
      if (engine === 'chrome') this.chromeCrashStreak = 0;
      return page;
    } catch (error) {
      if (engine === 'chrome' && isAuto && CHROME_CRASH_ERROR.test(error instanceof Error ? error.message : String(error))) {
        return this.recoverAutoChromeCrash(profile, registerPage, options, error);
      }
      throw error;
    }
  }

  private async recoverAutoChromeCrash(profile: string, registerPage: (page: Page) => void, options: OpenOptions, firstError: unknown): Promise<Page> {
    const fallback = this.fallbackAfterChrome();
    if (this.chromeCrashStreak < 2) {
      this.chromeCrashStreak++;
      if (this.chromeCrashStreak < 2) {
        try {
          const retried = await this.openEngine(profile, 'chrome', registerPage, options);
          this.chromeCrashStreak = 0;
          return retried;
        } catch (secondError) {
          if (!CHROME_CRASH_ERROR.test(secondError instanceof Error ? secondError.message : String(secondError))) throw secondError;
          this.chromeCrashStreak++;
          firstError = secondError;
        }
      }
    }
    this.chromeBrokenUntil = this.now() + this.chromeBreakerTtlMs;
    this.options.onWarning?.({ reason: 'chrome_auto_fallback', profile, fallback, ttlMs: this.chromeBreakerTtlMs, error: firstError instanceof Error ? firstError.message : String(firstError) });
    if (!fallback) throw firstError;
    return await this.openEngine(profile, fallback, registerPage, options);
  }

  /** Brings in the browser that the Waymark before this one left open for a profile (#142). */
  async resume(profile: string, engine: 'chrome' | 'edge' | 'chromium', registerPage: (page: Page) => void): Promise<BrowserContext> {
    return (await this.leases.hold(`${profile}:${engine}`, () => withoutAccess(() => this.launchInstance(profile, engine, registerPage)))).context;
  }

  private openEngine(profile: string, engine: Exclude<ConcreteEngine, 'electron'>, registerPage: (page: Page) => void, options: OpenOptions): Promise<Page> {
    // The browser outlives the call that needed it first, and its events are not that caller's.
    const launch = () => withoutAccess(() => this.options.launchInstance
      ? this.options.launchInstance(profile, engine, registerPage)
      : this.launchInstance(profile, engine, registerPage));
    return this.leases.open(`${profile}:${engine}`, launch, inst => this.newPage(inst), options);
  }

  private async isResponsive(page: Page): Promise<boolean> {
    if (typeof page.evaluate !== 'function') return !page.isClosed();
    return await bounded(page.evaluate('1'), BLANK_PROBE_TIMEOUT_MS).then(value => value === 1, () => false) && !page.isClosed();
  }

  /** A blank tab needs neither the network nor a site: a browser that cannot give one is of no use, unless others in it still are. */
  private async freshTab(inst: ActiveInstance): Promise<Page> {
    const opening = inst.context.newPage(), silentMs = await this.watch.outlasts(opening);
    if (silentMs === undefined || !await this.watch.answers(inst)) return await opening;
    const others = await Promise.all(inst.context.pages().filter(p => !p.isClosed()).map(p => this.isResponsive(p)));
    if (others.includes(true)) {
      void opening.then(late => late.close()).catch(() => undefined);
      throw new WaymarkError('TIMEOUT', `The browser of profile ${inst.profile} gave no new tab within ${Math.round(silentMs / 1000)} s. Its other tabs still answer, so it was left running. Use one of them, or close the profile's browser and try again.`, { profile: inst.profile, engine: inst.engine, silentMs });
    }
    await this.watch.end(inst, 'no_new_tab', silentMs);
    return await opening;
  }

  private async newPage(inst: ActiveInstance) {
    const { engine } = inst;
    this.contextProfiles.set(inst.context, inst.profile);
    const mark = (p: Page) => {
      this.externalPages.add(p);
      this.pageEngines.set(p, engine);
      return p;
    };
    if (!inst.usedInitialBlank) {
      // Taken before the first wait: whoever opens a tab at the same moment gets one of their own.
      inst.usedInitialBlank = true;
      const blank = inst.context.pages().find(p => !p.isClosed() && p.url() === 'about:blank');
      if (blank && await this.isResponsive(blank) && blank.url() === 'about:blank') return mark(blank);
      if (blank && !blank.isClosed()) void blank.close().catch(() => undefined);
    }
    const windowed = !this.config.browser.headless && engine !== 'camoufox' && engine !== 'firefox';
    return mark(windowed ? await this.windows.open(inst.context, () => this.freshTab(inst)) : await this.freshTab(inst));
  }

  private async launchInstance(profile: string, engine: Exclude<ConcreteEngine, 'electron'>, registerPage: (page: Page) => void): Promise<ActiveInstance> {
    const userDir = join(profileDataDir(this.config, profile), `engine-${engineStorageKey(this.config, profile, engine)}`);
    prepareIdentityMode(this.config, profile);
    this.watch.start();
    const lock = acquireUserDataLock(userDir, { role: 'control', port: this.config.server?.port });
    try {
      const active = engine === 'camoufox' || engine === 'firefox'
        ? await this.launchGecko(profile, engine, userDir, registerPage)
        : await this.launchChromium(profile, engine, userDir, registerPage);
      active.directHosts = directHostsOf(this.config, profile);
      const close = active.close;
      active.close = () => close().finally(() => lock.release());
      return active;
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  /** camoufox / firefox: the identity is decided before launch; its geo probe goes over the profile's desktop session when there is one. */
  private async launchGecko(profile: string, engine: 'camoufox' | 'firefox', userDir: string, registerPage: (page: Page) => void): Promise<ActiveInstance> {
    const fetchFn = this.identityPorts.sessionFetch?.(profile);
    // The pool chooses the node whose region the identity may need.
    if (proxyPlan(this.config, profile).mode === 'pool') await this.managedProxyPort(profile);
    const launched = await launchIdentity({ config: this.config, profile, engine, host: processHostGeo(), poolRegion: () => this.identityPorts.poolRegion?.(profile), poolNode: () => this.identityPorts.poolNode?.(profile), ...(fetchFn ? { read: echoReader(fetchFn) } : {}) });
    const persona = launched.identity.mode === 'persona' ? launched.identity.persona : undefined;
    const result = await this.launchGate.run(() => launchNonChromiumInstance({
      kind: engine, profile, userDir, config: this.config, persona,
      managedProxyPort: this.managedProxyPort,
      ensureBridgePort: (p, plan) => this.proxyBridge.ensurePort(p, plan)
    }));
    try {
      recordApplied(profile, engine, launched);
      this.contextProfiles.set(result.context, profile);
      for (const p of result.context.pages()) { this.externalPages.add(p); this.pageEngines.set(p, engine); }
      result.context.on('page', p => { this.externalPages.add(p); this.pageEngines.set(p, engine); registerPage(p); });
      this.onLaunch?.({ driver: engine, profile, executablePath: result.executablePath });
      const signIns = await tendSignIns(this.config, profile, engine, result.context);
      const close = async () => {
        signIns.stop();
        await signIns.lastLook().catch(() => undefined);
        await (result.browser ? result.browser.close() : result.context.close());
        await keepCachesInLimits(this.config, userDir);
      };
      return { engine, profile, browser: result.browser, context: result.context, usedInitialBlank: false, close };
    } catch (error) {
      await (result.browser ? result.browser.close() : result.context.close()).catch(() => undefined);
      throw error;
    }
  }

  private async launchChromium(profile: string, engine: 'chrome' | 'edge' | 'chromium', userDir: string, registerPage: (page: Page) => void): Promise<ActiveInstance> {
    const started = await launchStealthChromium({
      config: this.config, profile, engine, userDir,
      managedProxyPort: attachBridgeResolver(() => this.managedProxyPort(profile), (p, plan) => this.proxyBridge.ensurePort(p, plan)),
      poolRegion: () => this.identityPorts.poolRegion?.(profile),
      poolNode: () => this.identityPorts.poolNode?.(profile), newDevice: () => this.identityPorts.newDevice?.(profile),
      launchGate: this.launchGate, handedOver: taken => this.identityPorts.handedOver?.(taken)
    });
    try {
      this.contextProfiles.set(started.context, profile);
      for (const p of started.context.pages()) { this.externalPages.add(p); this.pageEngines.set(p, engine); }
      started.context.on('page', p => { this.externalPages.add(p); this.pageEngines.set(p, engine); registerPage(p); });
      this.onLaunch?.({ driver: engine, profile, executablePath: started.executablePath });
      return { engine, profile, browser: started.browser, context: started.context, usedInitialBlank: Boolean(adoptedTabs(started.context)), close: started.close };
    } catch (error) {
      await started.close().catch(() => undefined);
      throw error;
    }
  }

  async closeProfile(profile?: string): Promise<void> {
    let err: unknown;
    try { await this.leases.closeProfile(profile); }
    catch (error) { err = error; }
    if (profile) await this.proxyBridge.closeProfile(profile).catch(() => undefined);
    else await this.proxyBridge.closeAll().catch(() => undefined);
    if (err) throw err;
  }

  /** Ends the wait of everybody who has no browser yet. */
  drainQueued(error: () => WaymarkError): void { this.leases.drain(error); }
  closeAll(): Promise<void> { this.watch.stop(); return this.closeProfile(); }
}
