import { AsyncLocalStorage } from 'node:async_hooks';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { fromRoot } from '../../core/paths.js';
import { acquireUserDataLock, type UserDataLockMeta } from '../../core/userDataLock.js';
import { DEFAULT_PROFILE, directHostsOf, profileDataDir } from '../../profiles.js';
import { launchStealthChromium } from '../engine/stealthChromium.js';
import { prepareUploadDirectory } from '../media/uploadPaths.js';
import { prepareIdentityMode } from '../persona/IdentityResolver.js';
import { recover, RECOVERY_BUDGET_MS, recoveryRemainingMs, SELF_HEAL_MS, takeReconnectTransaction } from '../Recovery.js';
import { message } from '../runtimeHelpers.js';
import { timeLeft } from '../../core/deadline.js';
import { hygieneSettings } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { EXIT_MS } from '../engine/ownedProcess.js';
import { useOf } from './browserUse.js';
import { hasLeft, noteHandover, restoreTabs, takeOverBrowsers } from './Handover.js';
import { CONNECTION_LOST } from './browserGone.js';
import type { RuntimeState } from './RuntimeState.js';

/** How long a freshly launched profile browser may take to show its startup tab. */
const STARTUP_PAGE_WAIT_MS = 1500;
/** How long the browser may take to answer after the machine wakes before the connection counts as dead. */
const RESUME_PROBE_MS = 8000;
/** Short poll window during reattach so lazily attaching Playwright pages settle before isolating hung renderers (#77). */
const REATTACH_POLL_MS = 1500;
const REATTACH_POLL_STEP_MS = 100;
const MAX_ISOLATED_HUNG_TARGETS = 2;
/** A browser tells its end once. One that ended while it was being started, before anybody listened, has told nobody. */
const hasEnded = (context: BrowserContext): boolean => context.browser?.()?.isConnected?.() === false;
/** What a caller with a deadline of its own needs to still be told the reason. */
const ANSWER_MS = 300;

export class ConnectionManager {
  /** Bringing the browser back is nobody's call: it began in the events of the call that had opened it, which may have been given up since. */
  private readonly onItsOwn = AsyncLocalStorage.snapshot();

  constructor(private readonly s: RuntimeState) { s.handedOver = noteHandover(s); s.useOf = profile => useOf(s, profile); }

  async launch(): Promise<void> {
    if (this.s.reconnecting) await this.waitForRecovery();
    if (this.s.connectionFailed) throw this.s.degradedError();
    if (this.s.context && this.s.driver?.reconnect && Date.now() - this.s.lastCall > (this.s.config.browser.connectionProbeAfterMs ?? 60000)) await this.probeConnection();
    this.s.lastCall = Date.now();
    if (this.s.context) {
      if (this.defaultPending) await this.defaultPending;
      return;
    }
    if (this.s.shards?.ownsDefault()) { this.lockUserData(); await this.s.shards.start(); return; }
    if (this.serverReady) return await this.serverReady;
    await prepareUploadDirectory(this.s.config);
    if (!this.s.driver) prepareIdentityMode(this.s.config, DEFAULT_PROFILE);
    if (!this.s.driver) this.lockUserData();
    if (process.env.WAYMARK_SHARD_WORKER === '1' && !this.s.driver) return;
    if (this.s.driver) { await this.launchDefault(); await this.takeOver(); return; }
    // Server mode (#61): ready without a browser. The default profile's browser starts with its first tab, like any
    // named profile's, and the restored workspace waits as parked tabs, so an instance serving named profiles (or one
    // started with openHomeOnStartup: false) runs no idle default browser.
    this.serverReady ??= this.s.ops.restoreWorkspaceOnLaunch().then(() => this.takeOver()).catch(error => { this.serverReady = undefined; throw error; });
    await this.serverReady;
    if (this.s.config.browser.ambientMouse.enabled) this.s.ambient.start();
  }

  /** Browsers that the Waymark before this one left open (#142) go straight to their profiles. */
  private takeOver(): Promise<void> {
    return takeOverBrowsers(this.s, async (profile, engine, own) => {
      if (own) return await this.contextFor(profile);
      const context = await this.s.externalEngines.resume(profile, engine, page => { this.s.ops.register(page); });
      await restoreTabs(this.s, profile, context);
      return context;
    });
  }

  private serverReady?: Promise<void>;
  private defaultPending?: Promise<BrowserContext>;
  private probing?: Promise<void>;
  private async launchServerChromium(profile: string, userDir: string): Promise<{ context: BrowserContext; executablePath: string }> {
    const started = await launchStealthChromium({
      config: this.s.config, profile, engine: 'chromium', userDir,
      executablePath: this.s.resolveExecutable(),
      managedProxyPort: () => this.s.networkPool ? this.s.networkPool.endpoint(profile) : Promise.resolve(0),
      poolRegion: () => this.s.poolRegion(profile),
      poolNode: () => this.s.networkPool?.selected(profile),
      launchGate: this.s.externalEngines.getLaunchGate(),
      handedOver: taken => this.s.handedOver?.(taken)
    });
    return { context: started.context, executablePath: started.executablePath };
  }

  private launchDefault(): Promise<BrowserContext> {
    if (this.s.context) return Promise.resolve(this.s.context);
    return this.defaultPending ??= (async () => {
      let executablePath: string | undefined;
      if (this.s.driver) {
        this.s.context = this.s.driver.context;
        await this.s.ops.restoreWorkspaceOnLaunch();
        for (const page of this.s.context.pages()) {
          if (this.s.config.browser.automationViewport) await page.setViewportSize(this.s.config.browser.automationViewport);
          this.s.ops.register(page);
        }
      } else {
        this.s.defaultDirectHosts = directHostsOf(this.s.config, DEFAULT_PROFILE);
        const started = await this.launchServerChromium(DEFAULT_PROFILE, fromRoot(this.s.config.browser.userDataDir));
        executablePath = started.executablePath;
        if (!await restoreTabs(this.s, DEFAULT_PROFILE, started.context)) await this.quarantineStartupPages(started.context);
        this.s.context = started.context;
      }
      this.watch(this.s.context);
      // Do not open an about:blank page in desktop boot (#90 dark pit 2): boot.ts opens /home natively in uiSession()
      // without cold-spawning external Chrome before the local HTTP server is even up.
      if (this.s.config.browser.ambientMouse.enabled) this.s.ambient.start();
      if (this.s.driver) this.s.audit.record({ action: 'browser.launch', status: 'info', detail: { driver: 'electron', headless: this.s.config.browser.headless } });
      else this.recordServerLaunch(DEFAULT_PROFILE, executablePath);
      return this.s.context;
    })().finally(() => { this.defaultPending = undefined; });
  }

  private recordServerLaunch(profile: string, executablePath?: string): void {
    this.s.audit.record({
      action: 'browser.launch', status: 'info',
      detail: { driver: 'chromium', route: 'server-profile', profile, headless: this.s.config.browser.headless, ...(executablePath ? { executablePath } : {}) }
    });
  }

  /** Issue #10: one process per userData directory; a second launch on it fails at once, naming the holder. */
  private lockUserData(): void {
    this.s.userDataLock ??= acquireUserDataLock(fromRoot(this.s.config.browser.userDataDir), this.lockMeta());
  }

  private lockMeta(): UserDataLockMeta {
    const shard = process.env.WAYMARK_SHARD_ID;
    return shard ? { role: 'shard', shardId: Number(shard) } : { role: 'control', port: this.s.config.server.port };
  }

  async contextFor(profile: string): Promise<BrowserContext> {
    if (profile === DEFAULT_PROFILE || this.s.driver) return this.s.context ?? await this.launchDefault();
    let pending = this.s.profileContexts.get(profile);
    if (!pending) {
      pending = (async () => {
        const dir = profileDataDir(this.s.config, profile);
        prepareIdentityMode(this.s.config, profile);
        const lock = acquireUserDataLock(dir, this.lockMeta());
        const { context } = await this.launchServerChromium(profile, dir).catch(error => { lock.release(); throw error; });
        this.s.profileLocks.set(profile, lock);
        this.s.contextProfiles.set(context, profile);
        if (!await restoreTabs(this.s, profile, context)) await this.quarantineStartupPages(context);
        this.watchNamedProfile(profile, context);
        if (this.s.config.browser.ambientMouse.enabled) this.s.ambient.start();
        this.recordServerLaunch(profile);
        return context;
      })();
      pending.catch(() => this.s.profileContexts.delete(profile));
      this.s.profileContexts.set(profile, pending);
    }
    return await pending;
  }

  /**
   * A freshly launched server browser's own pages are not tabs (#62): the workspace file is the only record of which
   * tabs exist, so whatever else the folder's browser brings up (a session it restores after being killed) must never
   * become a tab, be counted, or be saved and multiplied by the next restart. The startup about:blank can attach a few
   * milliseconds after the launch resolves (seen on Windows with several profiles launching at once), so wait briefly
   * for it. One blank stays as a helper (the 'page' handler ignores it, the reconciler excuses it, and the profile's
   * first new tab claims it instead of opening a second one beside an orphan blank); the others are closed.
   */
  private async quarantineStartupPages(context: BrowserContext): Promise<void> {
    if (!context.pages().length) await context.waitForEvent('page', { timeout: STARTUP_PAGE_WAIT_MS }).catch(() => undefined);
    const pages = context.pages().filter(page => !page.isClosed());
    const keep = pages.find(page => !page.url() || page.url() === 'about:blank') ?? pages[0];
    if (!keep) return;
    this.s.helperPages.add(keep);
    if (keep.url() && keep.url() !== 'about:blank') await keep.goto('about:blank').catch(() => undefined);
    for (const page of pages) if (page !== keep) await page.close().catch(() => undefined);
  }

  private watchNamedProfile(profile: string, context: BrowserContext): void {
    context.on('page', page => this.s.ops.register(page));
    const lock = this.s.profileLocks.get(profile);
    const cleanup = () => {
      if (this.s.profileLocks.get(profile) !== lock) return;
      this.s.profileContexts.delete(profile);
      this.s.profileLocks.get(profile)?.release();
      this.s.profileLocks.delete(profile);
    };
    context.browser?.()?.once('disconnected', cleanup);
    context.once?.('close', cleanup);
    if (hasEnded(context)) cleanup();
  }

  watch(context: BrowserContext): void {
    context.on('page', page => this.s.ops.register(page));
    context.browser?.()?.once('disconnected', () => this.connectionLost(context));
    context.once?.('close', () => this.connectionLost(context));
    if (hasEnded(context)) this.connectionLost(context);
  }

  /**
   * How long one try to bring the browser back may take. A caller waits RECOVERY_BUDGET_MS at most; the try goes on. One
   * that is cut short on a computer without time ends the browser it was about to get, and the next one starts from
   * nothing (#283). It has the parts of a first start: the folder of the browser before it, the limit of a start, its tabs.
   */
  private recoveryBudget(): number {
    const start = hygieneSettings(this.s.config).launchCdpTimeoutMs + 300 * this.s.pages.size;
    return this.s.driver?.reconnect ? start : EXIT_MS + start + RECOVERY_BUDGET_MS;
  }

  /** Waits for the try under way, as long as a caller may wait, and says when to come back if it takes longer. */
  private async waitForRecovery(limit = RECOVERY_BUDGET_MS): Promise<void> {
    const recovery = this.s.reconnecting;
    if (!recovery) return;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), Math.max(0, Math.min(limit, timeLeft() - ANSWER_MS))); });
    try { if (await Promise.race([recovery, late])) throw this.s.degradedError(); }
    finally { clearTimeout(timer); }
  }

  connectionLost(context: BrowserContext, budget = this.recoveryBudget()): void {
    if (this.s.closing || this.s.context !== context || this.s.reconnecting || this.s.connectionFailed) return;
    this.s.lostAt = Date.now();
    this.s.disconnects++;
    this.s.navGate.drainQueued(() => new WaymarkError('CONNECTION_LOST', `${CONNECTION_LOST}.`, { mayHaveTakenEffect: false }));
    this.s.ambient.stop();
    this.s.dialogs.connectionLost();
    this.s.audit.record({ action: 'browser.disconnected', status: 'warning', detail: { tabs: this.s.pages.size } });
    this.recoverBrowser(budget);
  }

  private recoverBrowser(budget = this.recoveryBudget()): void {
    if (this.s.closing || this.s.reconnecting) return;
    const reconnect = this.s.driver?.reconnect?.bind(this.s.driver);
    if (!reconnect && this.s.driver) {
      this.s.connectionFailed = 'The browser driver disconnected and does not support reconnect';
      this.s.onStatus?.();
      return;
    }
    this.s.nextRecoveryAt = undefined;
    const old = this.s.context;
    // From here on it is more than a hiccup, and whoever looks at the state sees so.
    const shown = setTimeout(() => { this.s.connectionFailed ??= 'The browser is still reconnecting'; this.s.onStatus?.(); }, RECOVERY_BUDGET_MS);
    shown.unref();
    this.s.reconnecting = this.onItsOwn(() => recover(async signal => {
      // One that hangs still has the folder the next one starts in.
      if (!reconnect) await old?.close().catch(() => undefined);
      const context = reconnect ? await reconnect(signal)
        : (await this.launchServerChromium(DEFAULT_PROFILE, fromRoot(this.s.config.browser.userDataDir))).context;
      const tx = takeReconnectTransaction(context);
      const dispose = async () => {
        if (tx) await tx.dispose().catch(() => undefined);
        else if (reconnect) await context.browser()?.close().catch(() => undefined);
        else await context.close().catch(() => undefined);
      };
      try {
        if (signal.aborted || this.s.closing) throw signal.reason ?? new Error('Runtime closed');
        await this.reattach(context, signal);
      } catch (error) {
        await dispose();
        throw error;
      }
      await tx?.commit().catch(() => undefined);
    }, budget)).then(() => {
      const wasDegraded = Boolean(this.s.connectionFailed);
      this.s.connectionFailed = undefined;
      if (wasDegraded) this.s.onStatus?.();
    }, error => {
      if (this.s.closing) return;
      this.s.connectionFailed = `The browser connection was lost (${message(error).split('\n')[0]})`;
      this.s.audit.record({ action: 'browser.reconnect', status: 'failure', error: this.s.connectionFailed });
      this.s.onStatus?.();
      this.s.nextRecoveryAt = Date.now() + SELF_HEAL_MS;
      this.s.healTimer = setTimeout(() => this.recoverBrowser(), SELF_HEAL_MS).unref();
    }).finally(() => {
      clearTimeout(shown);
      this.s.reconnecting = undefined;
      // While one was being brought back, its end was taken for that of the one before.
      if (this.s.context && !this.s.connectionFailed && hasEnded(this.s.context)) this.connectionLost(this.s.context);
    });
  }

  /** One probe for all the callers that arrive together after a quiet spell. */
  private probeConnection(): Promise<void> {
    return this.probing ??= this.probeOnce().finally(() => { this.probing = undefined; });
  }

  /** Whether the browser still answers on its DevTools connection. */
  private async responds(browser: Browser, withinMs: number): Promise<boolean> {
    return await Promise.race([
      browser.newBrowserCDPSession().then(async cdp => { try { await cdp.send('Browser.getVersion'); return true; } finally { await cdp.detach().catch(() => undefined); } }).catch(() => false),
      new Promise<boolean>(resolve => { setTimeout(() => resolve(false), withinMs).unref?.(); })
    ]);
  }

  private async probeOnce(): Promise<void> {
    const context = this.s.context!;
    const browser = context.browser();
    if (!browser) return;
    const started = Date.now();
    // A computer without time for anyone is not a lost connection (#176).
    if (await this.responds(browser, this.s.health?.strain.recent ? RESUME_PROBE_MS : 3000)) return;
    this.s.audit.record({ action: 'browser.unresponsive', status: 'warning', detail: { quietMs: Date.now() - this.s.lastCall } });
    this.connectionLost(context);
    await this.waitForRecovery(RECOVERY_BUDGET_MS - (Date.now() - started));
    if (this.s.connectionFailed) throw this.s.degradedError();
  }

  /** Issue #16: verify CDP responsiveness after OS sleep/resume and force immediate reconnect (bypassing 30 s healTimer). */
  async verifyAndReconnectCdp(): Promise<boolean> {
    if (this.s.closing) return false;
    clearTimeout(this.s.healTimer);
    this.s.healTimer = undefined;
    if (!this.s.context && !this.s.connectionFailed) return true;
    const browser = this.s.context?.browser();
    // Right after a wake everything is slow, not dead: tearing a live connection down costs every agent its step.
    if (browser && !this.s.connectionFailed && await this.responds(browser, RESUME_PROBE_MS)) return true;
    this.s.connectionFailed = undefined;
    this.recoverBrowser();
    if (this.s.reconnecting) await this.s.reconnecting;
    return !this.s.connectionFailed;
  }

  private async collectPageTargets(context: BrowserContext): Promise<Array<readonly [Page, string | undefined]>> {
    return Promise.all(context.pages().map(async page => [page, await this.s.targetIdOf(page)] as const));
  }

  /** Poll briefly for attaching Playwright pages, then isolate 1–2 hung renderer targets instead of failing the whole reconnect (#77). */
  private async resolveReattachEntries(
    context: BrowserContext,
    byTarget: Map<string, number>,
    signal: AbortSignal
  ): Promise<{ entries: Array<readonly [Page, string | undefined]>; isolated: number[] }> {
    let entries = await this.collectPageTargets(context);
    if (!this.s.driver?.reconnect || !byTarget.size) return { entries, isolated: [] };
    const missingOf = (list: Array<readonly [Page, string | undefined]>) => {
      const attached = new Set(list.filter(([page]) => !page.isClosed()).map(([, target]) => target));
      return { attached, missing: new Set([...byTarget.keys()].filter(id => !attached.has(id))) };
    };
    let { attached, missing } = missingOf(entries);
    const pollUntil = Date.now() + Math.min(REATTACH_POLL_MS, recoveryRemainingMs(signal, REATTACH_POLL_MS));
    while (missing.size > 0 && Date.now() < pollUntil && !signal.aborted && !this.s.closing) {
      await new Promise(r => setTimeout(r, Math.min(REATTACH_POLL_STEP_MS, Math.max(1, pollUntil - Date.now()))));
      if (signal.aborted || this.s.closing) break;
      entries = await this.collectPageTargets(context);
      ({ attached, missing } = missingOf(entries));
    }
    if (!missing.size) return { entries, isolated: [] };
    const session = await context.browser()?.newBrowserCDPSession();
    if (!session) throw new Error('Cannot verify missing tab targets');
    try {
      const { targetInfos } = await session.send('Target.getTargets');
      const liveMissing = targetInfos.filter(t => missing.has(t.targetId));
      if (!liveMissing.length) return { entries, isolated: [] };
      const attachedMatched = [...byTarget.keys()].filter(id => attached.has(id)).length;
      const browserHealthy = context.browser()?.isConnected() !== false;
      const canIsolate = browserHealthy && liveMissing.length <= MAX_ISOLATED_HUNG_TARGETS && attachedMatched > 0 && attachedMatched >= liveMissing.length;
      if (!canIsolate) throw new Error('Live tab targets are still attaching');
      const isolated = liveMissing.map(t => byTarget.get(t.targetId)!).filter((id): id is number => id !== undefined);
      await Promise.allSettled(liveMissing.map(t => Promise.race([
        session.send('Target.closeTarget', { targetId: t.targetId }).catch(() => undefined),
        new Promise(r => setTimeout(r, 300).unref?.())
      ])));
      this.s.audit.record({ action: 'browser.reconnect.isolated', status: 'warning', detail: { reason: 'renderer_unresponsive', isolated, kept: attachedMatched } });
      return { entries, isolated };
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  private async reattach(context: BrowserContext, signal: AbortSignal): Promise<void> {
    const byTarget = new Map<string, number>();
    const previous = new Set<number>();
    for (const [id, page] of this.s.pages) {
      if (page.context?.() && page.context() !== this.s.context) continue;
      previous.add(id);
      const target = this.s.pageTargets.get(id);
      if (target) byTarget.set(target, id);
    }
    // A fresh server process may have restored its own copies. Only our parked ids own these addresses.
    if (!this.s.driver && context.pages().length) await this.quarantineStartupPages(context);
    const { entries, isolated } = this.s.driver ? await this.resolveReattachEntries(context, byTarget, signal) : { entries: [], isolated: [] };
    signal.throwIfAborted();
    if (this.s.closing) throw new Error('Runtime closed');
    this.s.context = context;
    const kept: number[] = [];
    for (const [page, target] of entries) {
      if (page.isClosed()) continue;
      const id = target ? byTarget.get(target) : undefined;
      if (id !== undefined) { this.s.ops.register(page, id); kept.push(id); }
      else this.s.ops.register(page);
    }
    const isolatedSet = new Set(isolated);
    for (const id of previous) {
      if (kept.includes(id)) continue;
      // A new server browser has no targets to reattach, even when disconnect preceded the page close.
      this.s.ops.unregister(id, isolatedSet.has(id) ? { kind: 'crash' } : this.s.driver
        ? { kind: 'reconnect' } : { kind: 'crash', cause: 'browser_ended' });
    }
    this.watch(context);
    this.s.lostAt = undefined;
    if (this.s.config.browser.ambientMouse.enabled) this.s.ambient.start();
    this.s.audit.record({
      action: 'browser.reconnect', status: 'success',
      detail: { kept: kept.length, closed: previous.size - kept.length, ...(isolated.length ? { isolated: isolated.length } : {}) }
    });
  }

  async close(): Promise<void> {
    // After a handover the tabs live on elsewhere; the workspace was written before they left.
    if (!hasLeft(this.s)) this.s.ops.persistWorkspaceNow();
    this.s.closing = true;
    const closing = () => new WaymarkError('BROWSER_DEGRADED', 'Waymark is closing.');
    this.s.navGate.drainQueued(closing);
    this.s.externalEngines.drainQueued(closing);
    clearTimeout(this.s.healTimer);
    this.s.stopShellEvents?.();
    this.s.ambient.stop();
    this.s.egress.close();
    if (this.s.driver) await this.s.driver.close();
    else if (this.s.context) await this.s.context.close();
    await this.s.externalEngines.closeAll();
    for (const pending of this.s.profileContexts.values()) await pending.then(context => context.close(), () => undefined).catch(() => undefined);
    this.s.profileContexts.clear();
    await this.s.networkPool?.close();
    await this.s.shards?.close();
    for (const lock of this.s.profileLocks.values()) lock.release();
    this.s.profileLocks.clear();
    this.s.userDataLock?.release();
    this.s.userDataLock = undefined;
    this.s.health?.close();
    this.s.context = undefined;
    this.s.pages.clear();
    await this.s.capabilities.close();
  }
}
