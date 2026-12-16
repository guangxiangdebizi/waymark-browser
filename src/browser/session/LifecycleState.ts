import { networkInterfaces } from 'node:os';
import { SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import type { AppConfig } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { profileNames } from '../../profiles.js';

export type RuntimeLifecyclePhase = 'starting' | 'running' | 'suspended' | 'resuming' | 'degraded';

export interface ColdStartProgress {
  phase: string;
  profilesConfigured: number;
  profilesInitialized: number;
}

export interface LivenessSnapshot {
  ok: true;
  state: RuntimeLifecyclePhase;
  pid: number;
  uptimeSec: number;
  lastTransitionAt: string;
  resumeCount: number;
  networkChanges: number;
}

export interface ProfileReadiness {
  profile: string;
  ready: boolean;
  tabs: number;
}

export interface ReadinessSnapshot {
  ok: boolean;
  state: RuntimeLifecyclePhase;
  reason?: string;
  coldStart: ColdStartProgress;
  profiles: ProfileReadiness[];
  lastTransitionAt: string;
}

/** Port interface decoupling LifecycleController from RuntimeState (prevents type-level cycles under tsPreCompilationDeps). */
export interface LifecycleHostPort {
  readonly config: Pick<AppConfig, 'profiles' | 'proxy' | 'browser'>;
  closing: boolean;
  disconnects: number;
  connectionFailed?: string;
  readonly hasDefaultContext: boolean;
  readonly initializedProfileCount: number;
  readonly pages: ReadonlyMap<number, { isClosed(): boolean }>;
  readonly pageProfiles: ReadonlyMap<number, string>;
  readonly ambient: { start(): void; stop(): void };
  readonly audit: { record(event: { actor: Actor; action: string; status: 'info' | 'warning'; detail: Record<string, unknown> }): unknown };
  onStatus?(): void;
}

const VIRTUAL_OR_TRANSIENT_IFACE = /^(?:lo\d*$|local area connection\*|本地连接\*|docker|br-|veth|virbr|utun|tun|tap|wg|tailscale|clash|mihomo|wsl|vethernet|hyper-v|teredo|isatap)/i;

function isLinkLocalAddress(address: string): boolean {
  const lower = address.toLowerCase();
  return lower.startsWith('169.254.') || lower.startsWith('fe80:');
}

export function currentNetworkSignature(): string {
  try {
    const nets = networkInterfaces();
    const parts: string[] = [];
    for (const [name, list] of Object.entries(nets)) {
      if (!list || VIRTUAL_OR_TRANSIENT_IFACE.test(name.trim())) continue;
      for (const item of list) {
        if (item.internal || isLinkLocalAddress(item.address)) continue;
        // Ignore temporary privacy IPv6 churn when comparing physical LAN/Wi-Fi routes; keep IPv4 + primary IPv6 prefix.
        const addr = item.family === 'IPv6' ? item.address.split(':').slice(0, 4).join(':') : item.address;
        parts.push(`${name}:${item.family}:${addr}`);
      }
    }
    parts.sort();
    return parts.join('|');
  } catch {
    return '';
  }
}

export interface LifecycleRecoveryHooks {
  resetNetworkSessions?: (mode: 'resume' | 'network_change') => Promise<void>;
  verifyAndReconnectCdp: () => Promise<boolean>;
  /** The machine is awake again: whatever was measured across the sleep is not load. */
  awake?: () => void;
  drainQueuedNavigations: (makeError: () => Error) => number;
}

const HEARTBEAT_INTERVAL_MS = 3000;
/** Listing the adapters blocks the main process (tens of ms on a busy Windows machine), so not on every heartbeat. */
const NETWORK_CHECK_MS = 15000;
const CLOCK_GAP_SUSPEND_MS = 20000;
/** A shorter sleep leaves connections alive; flushing them would only break downloads. */
const SHORT_SLEEP_MS = 30000;
/** Resetting the sessions' sockets may not hold the wake up. */
const RESET_LIMIT_MS = 5000;

/**
 * Issue #16: Explicit lifecycle state machine (`starting -> running -> suspended -> resuming -> running | degraded`)
 * across OS sleep/resume (`powerMonitor`), wall-clock sleep gaps, and debounced physical network changes.
 */
export class LifecycleController {
  private phase: RuntimeLifecyclePhase = 'starting';
  private lastTransitionAt = new Date().toISOString();
  private generation = 0;
  private resumeWork?: Promise<void>;
  private watchTimer?: ReturnType<typeof setInterval>;
  private netDebounce?: ReturnType<typeof setTimeout>;
  private lastNetSig = currentNetworkSignature();
  private lastTickAt = Date.now();
  private lastNetCheckAt = Date.now();
  private normalTicksWhileSuspended = 0;
  private suspendedAt?: number;
  private readonly bootAt = Date.now();
  resumeCount = 0;
  networkChanges = 0;
  coldStart: ColdStartProgress;

  constructor(private readonly host: LifecycleHostPort, private readonly hooks: LifecycleRecoveryHooks) {
    this.coldStart = {
      phase: 'binding_server',
      profilesConfigured: profileNames(host.config).length,
      profilesInitialized: 0,
    };
  }

  /** Degraded follows the connection itself, so a background reconnect ends it without another transition. */
  get state(): RuntimeLifecyclePhase {
    if (this.phase !== 'running' && this.phase !== 'degraded') return this.phase;
    return this.host.connectionFailed ? 'degraded' : 'running';
  }

  private transition(next: RuntimeLifecyclePhase, detail?: Record<string, unknown>): void {
    this.phase = next;
    this.lastTransitionAt = new Date().toISOString();
    if (detail) {
      try {
        this.host.audit.record({ actor: SYSTEM_ACTOR, action: 'system/lifecycle', status: next === 'degraded' ? 'warning' : 'info', detail: { state: next, ...detail } });
      } catch { /* bookkeeping */ }
    }
    this.host.onStatus?.();
  }

  markRunning(phase = 'ready'): void {
    this.coldStart.phase = phase;
    this.transition(this.host.connectionFailed ? 'degraded' : 'running', { reason: phase });
  }

  startNetworkWatch(intervalMs = HEARTBEAT_INTERVAL_MS): void {
    if (this.watchTimer || intervalMs <= 0) return;
    this.lastNetSig = currentNetworkSignature();
    this.lastTickAt = Date.now();
    this.watchTimer = setInterval(() => this.onWatchTick(intervalMs), intervalMs);
    this.watchTimer.unref?.();
  }

  private onWatchTick(intervalMs: number): void {
    const now = Date.now();
    const elapsed = now - this.lastTickAt;
    this.lastTickAt = now;
    if (elapsed > Math.max(CLOCK_GAP_SUSPEND_MS, intervalMs * 5) && this.phase === 'running') {
      void this.handleResume('clock_gap_wake');
      return;
    }
    if (this.phase === 'suspended') {
      // Auto-heal if the OS omitted a `resume` event while the process is clearly awake again.
      if (elapsed < intervalMs * 2.5 && ++this.normalTicksWhileSuspended >= 2) {
        this.normalTicksWhileSuspended = 0;
        void this.handleResume('heartbeat_auto_resume');
      }
      return;
    }
    this.normalTicksWhileSuspended = 0;
    if (now - this.lastNetCheckAt < NETWORK_CHECK_MS) return;
    this.lastNetCheckAt = now;
    const sig = currentNetworkSignature();
    if (sig && this.lastNetSig && sig !== this.lastNetSig) {
      const prev = this.lastNetSig;
      this.lastNetSig = sig;
      clearTimeout(this.netDebounce);
      this.netDebounce = setTimeout(() => { void this.handleNetworkChange(prev, sig); }, 3000);
      this.netDebounce.unref?.();
    } else if (sig) {
      this.lastNetSig = sig;
    }
  }

  stop(): void {
    clearInterval(this.watchTimer);
    clearTimeout(this.netDebounce);
    this.watchTimer = undefined;
    this.netDebounce = undefined;
  }

  assertOperational(_intent: 'read' | 'navigate' | 'write' = 'read'): void {
    if (this.phase === 'suspended' || this.phase === 'resuming') {
      throw this.resumingError();
    }
  }

  resumingError(): WaymarkError {
    return new WaymarkError(
      'BROWSER_RESUMING',
      `Waymark is ${this.phase === 'suspended' ? 'suspended' : 'resuming after OS sleep'}; retry after backoff.`,
      { state: this.phase, retryAfter: 1500, mayHaveTakenEffect: false }
    );
  }

  handleSuspend(reason = 'os_suspend'): void {
    if (this.host.closing) return;
    this.generation++;
    this.normalTicksWhileSuspended = 0;
    this.suspendedAt = Date.now();
    this.host.ambient.stop();
    this.host.disconnects++;
    const drained = this.hooks.drainQueuedNavigations(() => this.resumingError());
    this.transition('suspended', { reason, drainedNavigations: drained });
  }

  handleResume(reason = 'os_resume'): Promise<void> {
    if (this.host.closing) return Promise.resolve();
    if (this.resumeWork && this.phase === 'resuming') return this.resumeWork;
    const gen = ++this.generation;
    const shortSleep = this.suspendedAt !== undefined && Date.now() - this.suspendedAt < SHORT_SLEEP_MS;
    this.suspendedAt = undefined;
    this.normalTicksWhileSuspended = 0;
    this.resumeCount++;
    this.host.disconnects++;
    const drained = this.hooks.drainQueuedNavigations(() => this.resumingError());
    this.transition('resuming', { reason, resumeCount: this.resumeCount, drainedNavigations: drained });
    let run: Promise<void> | undefined;
    run = (async () => {
      try {
        if (!shortSleep) await this.resetSessions('resume');
        if (this.generation !== gen || this.host.closing) return;
        const cdpOk = await this.hooks.verifyAndReconnectCdp();
        if (this.generation !== gen || this.host.closing) return;
        if (!cdpOk || this.host.connectionFailed) {
          this.transition('degraded', { reason: 'cdp_reconnect_failed_on_resume' });
          return;
        }
        this.hooks.awake?.();
        this.transition('running', { reason: 'resumed', resumeCount: this.resumeCount });
        if (this.host.config.browser.ambientMouse.enabled) this.host.ambient.start();
      } catch (error) {
        // Staying in `resuming` would refuse every call from here on.
        if (this.generation === gen) this.transition('degraded', { reason: error instanceof Error ? error.message : String(error) });
      } finally {
        if (this.resumeWork === run) this.resumeWork = undefined;
      }
    })();
    this.resumeWork = run;
    return run;
  }

  private async resetSessions(mode: 'resume' | 'network_change'): Promise<void> {
    await Promise.race([
      this.hooks.resetNetworkSessions?.(mode).catch(() => undefined),
      new Promise<void>(resolve => { setTimeout(resolve, RESET_LIMIT_MS).unref?.(); })
    ]);
  }

  /** A physical network change: proxies and DNS are applied again and egresses probed; nothing in flight is aborted. */
  async handleNetworkChange(previousSig = '', nextSig = ''): Promise<void> {
    if (this.host.closing || this.phase === 'suspended' || this.phase === 'resuming') return;
    this.networkChanges++;
    try {
      this.host.audit.record({
        actor: SYSTEM_ACTOR,
        action: 'network.interface_changed',
        status: 'info',
        detail: { networkChanges: this.networkChanges, changed: previousSig !== nextSig }
      });
    } catch { /* ignore */ }
    await this.resetSessions('network_change');
  }

  liveness(): LivenessSnapshot {
    return {
      ok: true,
      state: this.state,
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - this.bootAt) / 1000),
      lastTransitionAt: this.lastTransitionAt,
      resumeCount: this.resumeCount,
      networkChanges: this.networkChanges,
    };
  }

  readiness(): ReadinessSnapshot {
    const names = profileNames(this.host.config);
    const tabCounts = new Map<string, number>();
    for (const [id, page] of this.host.pages) {
      if (page.isClosed()) continue;
      const p = this.host.pageProfiles.get(id) ?? 'default';
      tabCounts.set(p, (tabCounts.get(p) ?? 0) + 1);
    }
    const profiles: ProfileReadiness[] = names.map(profile => ({
      profile,
      ready: !this.host.connectionFailed && this.phase === 'running',
      tabs: tabCounts.get(profile) ?? 0,
    }));
    let effectiveState = this.state;
    let reason: string | undefined;
    if (this.host.connectionFailed) {
      effectiveState = 'degraded';
      reason = this.host.connectionFailed;
    } else if (effectiveState !== 'running') {
      reason = `lifecycle_${effectiveState}`;
    }
    const ok = !this.host.connectionFailed && effectiveState === 'running';
    return {
      ok,
      state: effectiveState,
      ...(reason ? { reason } : {}),
      coldStart: {
        ...this.coldStart,
        profilesInitialized: this.host.initializedProfileCount + (this.host.hasDefaultContext ? 1 : 0),
      },
      profiles,
      lastTransitionAt: this.lastTransitionAt,
    };
  }
}
