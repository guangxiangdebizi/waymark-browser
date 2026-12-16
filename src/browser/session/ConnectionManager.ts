import type { Browser, BrowserContext } from 'playwright-core';
import { fromRoot } from '../../core/paths.js';
import { acquireUserDataLock, type UserDataLockMeta } from '../../core/userDataLock.js';
import { DEFAULT_PROFILE, profileDataDir } from '../../profiles.js';
import { launchStealthChromium } from '../engine/stealthChromium.js';
import { prepareUploadDirectory } from '../media/uploadPaths.js';
import { recover, RECOVERY_BUDGET_MS, SELF_HEAL_MS } from '../Recovery.js';
import { message } from '../runtimeHelpers.js';
import { WaymarkError } from '../../errors.js';
import { CONNECTION_LOST, type RuntimeState } from './RuntimeState.js';

/** How long a freshly launched profile browser may take to show its startup tab. */
const STARTUP_PAGE_WAIT_MS = 1500;
/** How long the browser may take to answer after the machine wakes before the connection counts as dead. */
const RESUME_PROBE_MS = 8000;

export class ConnectionManager {
  constructor(private readonly s: RuntimeState) {}

  async launch(): Promise<void> {
    if (this.s.connectionFailed) throw this.s.degradedError();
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
    if (!this.s.driver) this.lockUserData();
    if (process.env.WAYMARK_SHARD_WORKER === '1' && !this.s.driver) return;
    if (this.s.driver) { await this.launchDefault(); return; }
    // Server mode (#61): ready without a browser. The default profile's browser starts with its first tab, like any
    // named profile's, and the restored workspace waits as parked tabs, so an instance serving named profiles (or one
    // started with openHomeOnStartup: false) runs no idle default browser.
    this.serverReady ??= this.s.ops.restoreWorkspaceOnLaunch().catch(error => { this.serverReady = undefined; throw error; });
    await this.serverReady;
  }

  private serverReady?: Promise<void>;
  private defaultPending?: Promise<BrowserContext>;
  private probing?: Promise<void>;
  private async launchServerChromium(profile: string, userDir: string, cdpTimeoutMs?: number): Promise<{ context: BrowserContext; executablePath: string }> {
    const started = await launchStealthChromium({
      config: this.s.config, profile, engine: 'chromium', userDir,
      executablePath: this.s.resolveExecutable(),
      launchGate: this.s.externalEngines.getLaunchGate(),
      stealthOffscreen: !this.s.config.browser.headless,
      ...(cdpTimeoutMs ? { cdpTimeoutMs } : {})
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
        const started = await this.launchServerChromium(DEFAULT_PROFILE, fromRoot(this.s.config.browser.userDataDir));
        executablePath = started.executablePath;
        await this.quarantineStartupPages(started.context);
        this.s.context = started.context;
      }
      this.watch(this.s.context);
      if (this.s.driver && !this.s.pages.size) await this.s.ops.newPage('about:blank');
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
        const lock = acquireUserDataLock(dir, this.lockMeta());
        const { context } = await this.launchServerChromium(profile, dir).catch(error => { lock.release(); throw error; });
        this.s.profileLocks.set(profile, lock);
        this.s.contextProfiles.set(context, profile);
        await this.quarantineStartupPages(context);
        this.watchNamedProfile(profile, context);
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
  }

  watch(context: BrowserContext): void {
    context.on('page', page => this.s.ops.register(page));
    context.browser?.()?.once('disconnected', () => this.connectionLost(context));
    context.once?.('close', () => this.connectionLost(context));
  }

  private recoveryBudget(background = false): number {
    // Reattaching a live desktop does not need to finish within one caller's HTTP deadline.
    const base = this.s.driver?.reconnect ? 20_000 : RECOVERY_BUDGET_MS;
    return background || this.s.driver?.reconnect ? Math.min(60_000, base + 300 * this.s.pages.size) : base;
  }

  private async waitForRecovery(limit = RECOVERY_BUDGET_MS): Promise<void> {
    const recovery = this.s.reconnecting;
    if (!recovery) return;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        if (this.s.reconnecting === recovery && !this.s.connectionFailed) {
          this.s.connectionFailed = 'The browser is still reconnecting';
          this.s.onStatus?.();
        }
        resolve();
      }, limit);
    });
    try { await Promise.race([recovery, deadline]); }
    finally { clearTimeout(timer); }
  }

  connectionLost(context: BrowserContext, budget = this.recoveryBudget()): void {
    if (this.s.closing || this.s.context !== context || this.s.reconnecting || this.s.connectionFailed) return;
    this.s.lostAt = Date.now();
    this.s.disconnects++;
    this.s.navGate.drainQueued(() => new WaymarkError('CONNECTION_LOST', `${CONNECTION_LOST}.`, { mayHaveTakenEffect: false }));
    this.s.ambient.stop();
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
    this.s.reconnecting = recover(async signal => {
      const context = reconnect ? await reconnect(signal)
        : (await this.launchServerChromium(DEFAULT_PROFILE, fromRoot(this.s.config.browser.userDataDir), budget)).context;
      if (signal.aborted || this.s.closing) {
        if (!reconnect) await context.close().catch(() => undefined);
        throw signal.reason ?? new Error('Runtime closed');
      }
      await this.reattach(context, signal);
    }, budget).then(() => {
      const wasDegraded = Boolean(this.s.connectionFailed);
      this.s.connectionFailed = undefined;
      if (wasDegraded) this.s.onStatus?.();
    }, error => {
      if (this.s.closing) return;
      this.s.connectionFailed = `The browser connection was lost (${message(error).split('\n')[0]})`;
      this.s.audit.record({ action: 'browser.reconnect', status: 'failure', error: this.s.connectionFailed });
      this.s.onStatus?.();
      // Nobody waits on a background attempt, so it gets the time that many tabs need to attach again.
      this.s.healTimer = setTimeout(() => this.recoverBrowser(this.recoveryBudget(true)), SELF_HEAL_MS).unref();
    }).finally(() => { this.s.reconnecting = undefined; });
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
    if (await this.responds(browser, 3000)) return;
    this.s.audit.record({ action: 'browser.unresponsive', status: 'warning', detail: { quietMs: Date.now() - this.s.lastCall } });
    this.connectionLost(context);
    await this.waitForRecovery(Math.max(1, RECOVERY_BUDGET_MS - (Date.now() - started)));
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

  private async reattach(context: BrowserContext, signal: AbortSignal): Promise<void> {
    const byTarget = new Map<string, number>();
    const previous = new Set<number>();
    for (const [id, page] of this.s.pages) {
      if (page.context?.() && page.context() !== this.s.context) continue;
      previous.add(id);
      const target = this.s.pageTargets.get(id);
      if (target) byTarget.set(target, id);
    }
    const kept: number[] = [];
    const entries = await Promise.all(context.pages().map(async page => [page, await this.s.targetIdOf(page)] as const));
    if (this.s.driver?.reconnect && byTarget.size) {
      // A missing Playwright Page can mean delayed attachment, not a closed tab.
      const attached = new Set(entries.filter(([page]) => !page.isClosed()).map(([, target]) => target));
      const missing = new Set([...byTarget.keys()].filter(id => !attached.has(id)));
      if (missing.size) {
        const session = await context.browser()?.newBrowserCDPSession();
        if (!session) throw new Error('Cannot verify missing tab targets');
        try {
          const { targetInfos } = await session.send('Target.getTargets');
          if (targetInfos.some(t => missing.has(t.targetId))) throw new Error('Live tab targets are still attaching');
        } finally { await session.detach().catch(() => undefined); }
      }
    }
    signal.throwIfAborted();
    if (this.s.closing) throw new Error('Runtime closed');
    this.s.context = context;
    for (const [page, target] of entries) {
      if (page.isClosed()) continue;
      const id = target ? byTarget.get(target) : undefined;
      if (id !== undefined) { this.s.ops.register(page, id); kept.push(id); }
      else this.s.ops.register(page);
    }
    for (const id of previous) if (!kept.includes(id)) this.s.ops.unregister(id, { kind: 'reconnect' });
    this.watch(context);
    this.s.lostAt = undefined;
    if (this.s.config.browser.ambientMouse.enabled) this.s.ambient.start();
    this.s.audit.record({ action: 'browser.reconnect', status: 'success', detail: { kept: kept.length, closed: previous.size - kept.length } });
  }

  async close(): Promise<void> {
    this.s.ops.persistWorkspaceNow();
    this.s.closing = true;
    this.s.navGate.drainQueued(() => new WaymarkError('BROWSER_DEGRADED', 'Waymark is closing.'));
    clearTimeout(this.s.healTimer);
    this.s.stopShellEvents?.();
    this.s.ambient.stop();
    if (this.s.driver) await this.s.driver.close();
    else if (this.s.context) await this.s.context.close();
    await this.s.externalEngines.closeAll();
    for (const pending of this.s.profileContexts.values()) await pending.then(context => context.close(), () => undefined).catch(() => undefined);
    this.s.profileContexts.clear();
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
