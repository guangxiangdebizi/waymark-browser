import { networkInterfaces } from 'node:os';
import { SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { limitMs } from '../../core/deadline.js';
import type { AppConfig } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { host as thisComputer, type HostPlatform, type SleepMark } from '../../platform.js';
import type { StrainCause } from '../hygiene/HostStrain.js';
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
  circuitState: 'closed' | 'open' | 'half_open';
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
  readonly egressHealth: { profileHealth(profile: string): { state: string } };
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
  probeEgresses: () => Promise<void>;
  /** The machine is awake again: whatever was measured across the sleep is not load. */
  awake?: () => void;
  drainQueuedNavigations: (makeError: () => Error) => number;
  /** The computer was awake and gave this process no time for `lostMs`. `own`: this process filled that time itself. */
  stalled?: (lostMs: number, own: boolean) => Promise<StrainCause>;
  /** Close what nobody uses, so that a computer without free memory gets some back. */
  relieve?: () => void;
}

const HEARTBEAT_INTERVAL_MS = 3000;
/** Listing the adapters blocks the main process (tens of ms on a busy Windows machine), so not on every heartbeat. */
const NETWORK_CHECK_MS = 15000;
const CLOCK_GAP_SUSPEND_MS = 20000;
/** A heartbeat this much late is a stall; from the second value on, the system is asked whether the computer slept. */
const LATE_MS = 1000, ASK_MS = 5000;
/** Stalls come in rows while a computer pages: one ledger entry a minute says how many. */
const STALL_LOG_MS = 60000;
/** How long a call waits for the end of a resume. */
const HOLD_MS = 15000;
/** A shorter sleep leaves connections alive; flushing them would only break downloads. */
const SHORT_SLEEP_MS = 30000;
/** Resetting the sessions' sockets may not hold the wake up. */
const RESET_LIMIT_MS = 5000;

/**
 * Issue #16: Explicit lifecycle state machine (`starting -> running -> suspended -> resuming -> running | degraded`)
 * across OS sleep/resume (`powerMonitor`), sleep that only a gap in the heartbeat shows, and debounced physical network
 * changes. A gap alone proves no sleep: a computer that pages, or a program that takes all its time, leaves the same one.
 * So the system is asked (HostPlatform.sleptSince), and without its yes nothing is restarted (#176).
 */
export class LifecycleController {
  private phase: RuntimeLifecyclePhase = 'starting';
  private lastTransitionAt = new Date().toISOString();
  private generation = 0;
  private resumeWork?: Promise<void>;
  private watchTimer?: ReturnType<typeof setInterval>;
  private netDebounce?: ReturnType<typeof setTimeout>;
  private lastNetSig = currentNetworkSignature();
  private lastTickAt: number;
  private lastMark: SleepMark;
  private lastCpu = process.cpuUsage();
  private judging?: Promise<void>;
  private stalls = 0;
  private lastStallLog = -Infinity;
  private lastNetCheckAt = Date.now();
  private normalTicksWhileSuspended = 0;
  private intervalMs = HEARTBEAT_INTERVAL_MS;
  private suspendedAt?: number;
  private readonly bootAt = Date.now();
  resumeCount = 0;
  networkChanges = 0;
  coldStart: ColdStartProgress;

  constructor(private readonly host: LifecycleHostPort, private readonly hooks: LifecycleRecoveryHooks, private readonly computer: HostPlatform = thisComputer) {
    this.lastTickAt = computer.uptimeMs();
    this.lastMark = computer.sleepMark();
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
    this.beat();
    this.intervalMs = intervalMs;
    this.watchTimer = setInterval(() => this.onWatchTick(intervalMs), intervalMs);
    this.watchTimer.unref?.();
  }

  private onWatchTick(intervalMs: number): void {
    const { elapsed, mark, cpuMs } = this.beat(), late = elapsed - intervalMs, now = Date.now();
    if (late > LATE_MS && this.phase === 'running') {
      const judging = this.judgeGap(mark, late, cpuMs, elapsed > Math.max(CLOCK_GAP_SUSPEND_MS, intervalMs * 5)).catch(() => undefined);
      this.judging = judging;
      void judging.finally(() => { if (this.judging === judging) this.judging = undefined; });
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

  /** One beat: what passed since the last one, sleep included, and how much of it this process worked. */
  private beat(): { elapsed: number; mark: SleepMark; cpuMs: number } {
    const now = this.computer.uptimeMs(), cpu = process.cpuUsage(this.lastCpu), last = { elapsed: now - this.lastTickAt, mark: this.lastMark, cpuMs: (cpu.user + cpu.system) / 1000 };
    this.lastTickAt = now;
    this.lastMark = this.computer.sleepMark();
    this.lastCpu = process.cpuUsage();
    return last;
  }

  /** How late the next beat is by now. */
  overdueMs(): number {
    const late = this.watchTimer ? this.computer.uptimeMs() - this.lastTickAt - this.intervalMs : 0;
    return late > LATE_MS ? late : 0;
  }

  private async judgeGap(mark: SleepMark, late: number, cpuMs: number, long: boolean): Promise<void> {
    const slept = late > ASK_MS ? await this.computer.sleptSince(mark) : false;
    if (this.host.closing) return;
    if (slept) {
      if (long && this.phase === 'running') void this.handleResume('clock_gap_wake');
      return;
    }
    const own = cpuMs >= late / 2;
    const reading = await this.hooks.stalled?.(late, own);
    this.stalls++;
    if (late <= ASK_MS) return;
    if (reading?.cause === 'memory') this.hooks.relieve?.();
    if (this.computer.uptimeMs() - this.lastStallLog < STALL_LOG_MS) return;
    this.lastStallLog = this.computer.uptimeMs();
    try {
      this.host.audit.record({ actor: SYSTEM_ACTOR, action: 'system/stalled', status: 'warning', detail: {
        lostMs: Math.round(late), stalls: this.stalls, slept: slept === undefined ? 'unknown' : 'no', cause: own ? 'waymark' : reading?.cause ?? 'unknown', ownCpuMs: Math.round(cpuMs),
        ...(reading?.hostTotalMb ? { hostAvailableMb: reading.hostAvailableMb, hostTotalMb: reading.hostTotalMb } : {})
      } });
    } catch { /* bookkeeping */ }
    this.stalls = 0;
  }

  stop(): void {
    clearInterval(this.watchTimer);
    clearTimeout(this.netDebounce);
    this.watchTimer = undefined;
    this.netDebounce = undefined;
  }

  /** Resolves when calls may run: at once as a rule, after a gap was explained, and after a resume when that is short. */
  async operational(): Promise<void> {
    if (this.judging) await this.judging;
    const until = performance.now() + limitMs(HOLD_MS);
    while (this.phase === 'resuming' && this.resumeWork && performance.now() < until) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.resumeWork, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(1, until - performance.now())); })]);
      clearTimeout(timer);
    }
    this.assertOperational();
  }

  assertOperational(): void {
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
        void this.hooks.probeEgresses().catch(() => undefined);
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
    void this.hooks.probeEgresses().catch(() => undefined);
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
    const profiles: ProfileReadiness[] = names.map(profile => {
      const health = this.host.egressHealth.profileHealth(profile);
      const circuitState = health.state as 'closed' | 'open' | 'half_open';
      return {
        profile,
        ready: circuitState !== 'open' && !this.host.connectionFailed && this.phase === 'running',
        circuitState,
        tabs: tabCounts.get(profile) ?? 0,
      };
    });
    const anyEgressOpen = profiles.some(p => p.circuitState === 'open');
    const allEgressesOpen = profiles.length > 0 && profiles.every(p => p.circuitState === 'open');
    let effectiveState = this.state;
    let reason: string | undefined;
    if (this.host.connectionFailed) {
      effectiveState = 'degraded';
      reason = this.host.connectionFailed;
    } else if (effectiveState === 'running' && allEgressesOpen) {
      effectiveState = 'degraded';
      reason = 'all_profile_egresses_open';
    } else if (effectiveState === 'running' && anyEgressOpen) {
      reason = 'partial_egress_degraded';
    } else if (effectiveState !== 'running') {
      reason = `lifecycle_${effectiveState}`;
    }
    // Broken proxies are a per-profile fact, not an engine failure: a supervisor restarting on them would kill healthy profiles too.
    const ok = !this.host.connectionFailed && (effectiveState === 'running' || reason === 'all_profile_egresses_open');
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
