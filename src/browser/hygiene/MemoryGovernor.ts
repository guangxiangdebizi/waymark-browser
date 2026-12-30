import type { BrowserContext } from 'playwright-core';
import { runAs, SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { HygieneSettings } from '../../core/options.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { browserPidOf } from '../engine/ownedProcess.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { hasUnsavedInput, parkableTabs, profileLease, tabLease } from './leases.js';
import { systemMemoryReader, type HostMemory, type MemoryReader, type ProcessRoot, type TreeMemory } from './processMemory.js';
import { parkUnleasedProfile } from './ProfileParking.js';
import { parkSingleTab } from './TabEvictor.js';

export type MemoryLevel = 'ok' | 'soft' | 'hard';
/** A level ends only this far below the share that started it, so use around a limit does not switch it on and off. */
const HYSTERESIS = 0.05;
/** Tabs parked per run: the next measurement shows what they freed before more go. */
const TABS_PER_RUN = 3;
const REPORT_MAX_AGE_MS = 10_000;
/** Health answers within this however long a reading takes (Windows asks a PowerShell, several hundred ms). */
const REPORT_WAIT_MS = 100;

export interface MemorySample { host: HostMemory; trees: Map<string, TreeMemory>; browserMb: number; ratio: number; at: string }
export interface MemoryReport {
  level: MemoryLevel; ratio: number; browserMb: number; budgetMb: number; hostTotalMb: number; hostAvailableMb: number; appMb: number; sampledAt: string;
  profiles: Array<{ profile: string; shard?: number; memoryMb: number; processes: number }>;
  shards: Array<{ id: number; memoryMb: number }>;
  parkedTabs: number; parkedProfiles: number;
}
export interface MemoryActions { level: MemoryLevel; parkedTabs: number[]; parkedProfiles: string[] }

/** The engine shards as the governor sees them (ShardCoordinator): it measures and decides for all of them here. */
export interface MemoryShardPort {
  workers(): Array<{ shardId: number; pid: number }>;
  engines(): Array<{ shardId: number; profile: string; pid: number }>;
  liveTabs(profile: string): Array<{ id: number; idleMs: number }>;
  parkProfile(shardId: number, profile: string, minIdleMs: number): Promise<void>;
  parkTab(id: number, minIdleMs: number): Promise<boolean>;
}

interface Engine extends ProcessRoot { profile: string; shardId?: number }
interface Candidate extends Engine { idleMs: number; memoryMb: number; tabs: number[] }

const within = (work: Promise<unknown>, ms: number) => new Promise<void>(done => {
  const timer = setTimeout(done, ms);
  void work.finally(() => { clearTimeout(timer); done(); });
});

/** How much of the memory at hand is used: of the computer (or container), and of the browsers' own budget if one is set. */
export function memoryRatio(host: HostMemory, browserMb: number, budgetMb: number): number {
  const ofHost = host.totalMb > 0 ? 1 - host.availableMb / host.totalMb : 0;
  return Math.round(Math.max(ofHost, budgetMb > 0 ? browserMb / budgetMb : 0) * 1000) / 1000;
}

export function nextLevel(previous: MemoryLevel, ratio: number, soft: number, hard: number): MemoryLevel {
  if (ratio >= hard || (previous === 'hard' && ratio >= hard - HYSTERESIS)) return 'hard';
  return ratio >= soft || (previous !== 'ok' && ratio >= soft - HYSTERESIS) ? 'soft' : 'ok';
}

/**
 * Issue #100: keeps the browsers of all profiles, local ones and those on engine shards, within the memory there is.
 * Above the soft limit it parks idle agent tabs; above the hard limit it closes the browsers of the profiles unused for
 * longest, until enough is freed. Whatever anyone still needs (leases.ts) is left alone, and so is the window used last
 * (lastWindow). Idle time comes from a monotonic clock. Parked tabs keep their ids and load again on their next use.
 */
export class MemoryGovernor {
  shards?: MemoryShardPort;
  level: MemoryLevel = 'ok';
  private parkedTabs = 0;
  private parkedProfiles = 0;
  private last?: MemorySample;
  private lastAt = -Infinity;
  private sampling?: Promise<MemorySample>;
  /** Browsers seen, and since when: one without any tab has been idle since then. */
  private readonly firstSeen = new Map<string, number>();
  private engines: Engine[] = [];
  /** Why a browser could not be parked, so that the same reason is written to the ledger once and not every run. */
  private readonly skipped = new Map<string, string>();

  constructor(
    private readonly s: RuntimeState,
    private readonly settings: HygieneSettings,
    private readonly contexts: () => Promise<Array<[string, BrowserContext]>>,
    private readonly reader: MemoryReader = systemMemoryReader(),
    private readonly now: () => number = () => performance.now(),
    /** A shard worker only reports its browsers: the control plane sees all of them and knows the tasks and people. */
    private readonly passive = process.env.WAYMARK_SHARD_WORKER === '1'
  ) {}

  private get soft(): number { return Math.min(this.settings.memorySoftRatio, this.settings.memoryHardRatio); }

  /** The browser process of every profile this process runs itself. */
  async localEngines(): Promise<Array<{ profile: string; pid: number }>> {
    const open: Array<[string, BrowserContext]> = [...await this.contexts(), ...(this.s.externalEngines.activeProfiles?.() ?? []).map(item => [item.profile, item.context] as [string, BrowserContext])];
    return open.flatMap(([profile, context]) => { const pid = browserPidOf(context); return pid ? [{ profile, pid }] : []; });
  }

  /** Runs on every tick, pressure or not: the idle time of a tab nobody has used yet starts when it is first seen. */
  private async allEngines(): Promise<Engine[]> {
    for (const id of this.s.pages.keys()) this.s.observedAt.idleMs(id);
    const local = (await this.localEngines()).map(({ profile, pid }) => ({ key: `engine:${pid}`, pid, profile }));
    const remote = (this.shards?.engines() ?? []).map(({ shardId, profile, pid }) => ({ key: `engine:${pid}`, pid, profile, shardId }));
    const engines = [...local, ...remote];
    const keys = new Set(engines.map(engine => engine.key));
    for (const key of this.firstSeen.keys()) if (!keys.has(key)) { this.firstSeen.delete(key); this.skipped.delete(key); }
    for (const key of keys) if (!this.firstSeen.has(key)) this.firstSeen.set(key, this.now());
    return engines;
  }

  /** One reading of the process table for all browsers; callers during a reading share it. */
  sample(): Promise<MemorySample> {
    this.sampling ??= this.measure().finally(() => { this.sampling = undefined; });
    return this.sampling;
  }

  private async measure(): Promise<MemorySample> {
    this.engines = await this.allEngines();
    const workers = (this.shards?.workers() ?? []).map(({ shardId, pid }) => ({ key: `shard:${shardId}`, pid }));
    const [host, trees] = await Promise.all([this.reader.host(), this.reader.trees([{ key: 'app', pid: process.pid }, ...workers, ...this.engines])]);
    // In the desktop app this process is a browser as well: its own tabs are in its tree.
    const browserMb = this.engines.reduce((sum, engine) => sum + (trees.get(engine.key)?.memoryMb ?? 0), this.s.driver ? trees.get('app')?.memoryMb ?? 0 : 0);
    this.last = { host, trees, browserMb, ratio: memoryRatio(host, browserMb, this.settings.maxBrowserMemoryMb), at: new Date().toISOString() };
    this.lastAt = this.now();
    return this.last;
  }

  /** Reading every process costs something; while the computer has room and no budget is set, its own figure is enough. */
  private async needsSample(): Promise<boolean> {
    if (this.settings.maxBrowserMemoryMb > 0 || this.level !== 'ok') return true;
    return memoryRatio(await this.reader.host(), 0, 0) >= this.soft;
  }

  /** One run (every reconcile interval): measure, and park what is idle when memory is short. */
  async tick(trigger: string): Promise<MemoryActions | undefined> {
    if (this.passive || !this.settings.enabled || !(this.settings.idleProfileParkMs > 0) || this.s.closing || this.s.paused) return undefined;
    await this.allEngines();
    if (!await this.needsSample()) return undefined;
    const sample = await this.sample();
    this.level = nextLevel(this.level, sample.ratio, this.soft, this.settings.memoryHardRatio);
    const done: MemoryActions = { level: this.level, parkedTabs: [], parkedProfiles: [] };
    if (this.level === 'hard') await this.parkProfiles(sample, trigger, done);
    // Below the hard limit, or when no whole profile could go, single tabs.
    if (this.level === 'soft' || (this.level === 'hard' && !done.parkedProfiles.length)) await this.parkTabs(sample, trigger, done);
    this.parkedTabs += done.parkedTabs.length;
    this.parkedProfiles += done.parkedProfiles.length;
    return done;
  }

  /** What has to go for the share in use to fall below the soft limit. */
  private excessMb({ host, browserMb }: MemorySample): number {
    const budget = this.settings.maxBrowserMemoryMb;
    return Math.max(host.totalMb * (1 - this.soft) - host.availableMb, budget > 0 ? browserMb - budget * this.soft : 0);
  }

  private idleMsOf(engine: Engine): number {
    const idle = engine.shardId === undefined ? parkableTabs(this.s, engine.profile).map(id => this.s.observedAt.idleMs(id)) : this.shards!.liveTabs(engine.profile).map(tab => tab.idleMs);
    return Math.min(this.now() - this.firstSeen.get(engine.key)!, ...idle);
  }

  /**
   * The profile whose window was used last. It stays open: what a person does with their own mouse in Chrome or Edge is
   * not seen here, and a window that vanishes in front of them because another program needs memory explains itself to
   * nobody. Where the browsers are over the budget somebody set for them, it goes in its turn like the others.
   */
  private lastWindow(sample: MemorySample): string | undefined {
    const budget = this.settings.maxBrowserMemoryMb;
    if (this.s.config.browser.headless || (budget > 0 && sample.browserMb > budget * this.soft)) return undefined;
    const windows = this.engines.filter(engine => engine.shardId === undefined).map(engine => ({ profile: engine.profile, idleMs: this.idleMsOf(engine) }));
    return windows.sort((a, b) => a.idleMs - b.idleMs)[0]?.profile;
  }

  /** Profiles nobody holds, unused for longest first. The page checks (unsaved input) come right before each is parked. */
  private candidates(sample: MemorySample): Candidate[] {
    const minIdleMs = this.settings.idleProfileParkMs, last = this.lastWindow(sample);
    return this.engines.flatMap(engine => {
      const memoryMb = sample.trees.get(engine.key)?.memoryMb ?? 0;
      const tabs = engine.shardId === undefined ? parkableTabs(this.s, engine.profile) : this.shards!.liveTabs(engine.profile).map(tab => tab.id);
      const idleMs = this.idleMsOf(engine);
      if (!memoryMb || (engine.shardId === undefined && engine.profile === last) || !this.closable(engine) || idleMs < minIdleMs || profileLease(this.s, engine.profile, tabs)) return [];
      return [{ ...engine, idleMs, memoryMb, tabs }];
    }).sort((a, b) => b.idleMs - a.idleMs);
  }

  /** The server's own default browser, here or on a shard, cannot be closed on its own (parkProfile). */
  private closable({ profile, shardId }: Engine): boolean {
    if (shardId !== undefined) return profile !== DEFAULT_PROFILE;
    return this.s.profileContexts.has(profile) || Boolean(this.s.externalEngines.contextIfOpen(profile));
  }

  private async parkProfiles(sample: MemorySample, trigger: string, done: MemoryActions): Promise<void> {
    let excess = this.excessMb(sample);
    for (const candidate of this.candidates(sample)) {
      if (excess <= 0) return;
      const { profile, shardId, memoryMb } = candidate;
      const detail = { stage: 'memory_park_profile', reason: trigger, profile, ...(shardId !== undefined ? { shardId } : {}), memoryMb, idleMs: Math.round(candidate.idleMs), ratio: sample.ratio, tabs: candidate.tabs };
      try {
        await this.parkCandidate(candidate);
        excess -= memoryMb;
        done.parkedProfiles.push(profile);
        this.record('info', detail);
      } catch (error) {
        // Somebody began to use it, a form is half filled in, or its browser will not close: the next one, then.
        const skipped = error instanceof Error ? error.message : String(error);
        if (this.skipped.get(candidate.key) !== skipped) this.record('warning', { ...detail, skipped });
        this.skipped.set(candidate.key, skipped);
      }
    }
  }

  private async parkCandidate({ profile, shardId }: Candidate): Promise<void> {
    const minIdleMs = this.settings.idleProfileParkMs;
    if (shardId !== undefined) return await runAs(SYSTEM_ACTOR, () => this.shards!.parkProfile(shardId, profile, minIdleMs));
    await parkUnleasedProfile(this.s, profile, { minIdleMs });
    this.s.ops.persistWorkspace?.();
  }

  private async parkTabs(sample: MemorySample, trigger: string, done: MemoryActions): Promise<void> {
    const minIdleMs = this.settings.idleProfileParkMs, last = this.lastWindow(sample);
    const pinned = this.s.config.browser.hygiene?.pinnedProfiles ?? [];
    const local = [...this.s.pages.keys()].map(id => ({ id, idleMs: this.s.observedAt.idleMs(id), remote: false }));
    const remote = [...new Set((this.shards?.engines() ?? []).map(engine => engine.profile))].flatMap(profile => this.shards!.liveTabs(profile)).map(tab => ({ ...tab, remote: true }));
    const idle = [...local, ...remote].filter(tab => tab.idleMs >= minIdleMs && !pinned.includes(this.s.pageProfiles.get(tab.id) ?? DEFAULT_PROFILE) && !tabLease(this.s, tab.id)).sort((a, b) => b.idleMs - a.idleMs);
    for (const tab of idle) {
      if (done.parkedTabs.length >= TABS_PER_RUN) return;
      if (!tab.remote && this.endsWindow(tab.id, last)) continue;
      try {
        if (!await (tab.remote ? runAs(SYSTEM_ACTOR, () => this.shards!.parkTab(tab.id, minIdleMs)) : parkIdleTab(this.s, tab.id, minIdleMs))) continue;
        done.parkedTabs.push(tab.id);
        this.record('info', { stage: 'memory_park_tab', reason: trigger, idleMs: Math.round(tab.idleMs), ratio: sample.ratio }, tab.id);
      } catch { /* the next one */ }
    }
  }

  /** Whether the window used last would close with this tab. */
  private endsWindow(id: number, last: string | undefined): boolean {
    const page = this.s.pages.get(id), profile = this.s.pageProfiles.get(id) ?? DEFAULT_PROFILE;
    return profile === last && Boolean(page && this.s.externalEngines.has(page)) && parkableTabs(this.s, profile).length === 1;
  }

  private record(status: 'info' | 'warning', detail: Record<string, unknown>, pageId?: number): void {
    try { this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'system/reconcile', status, ...(pageId !== undefined ? { pageId } : {}), detail }); }
    catch { /* bookkeeping */ }
  }

  /** For GET /api/health. The last reading answers at once; an old or missing one is replaced in the background. */
  async report(): Promise<MemoryReport | undefined> {
    if (this.passive) return undefined;
    const fresh = this.last && this.now() - this.lastAt < REPORT_MAX_AGE_MS;
    const reading = fresh ? undefined : this.sample().catch(() => undefined);
    const open = await this.allEngines();
    const known = open.every(engine => this.last?.trees.has(engine.key));
    if (!this.last || !known) await within(reading ?? this.sample().catch(() => undefined), REPORT_WAIT_MS);
    const sample = this.last;
    if (!sample) return undefined;
    const memoryOf = (key: string) => sample.trees.get(key)?.memoryMb ?? 0;
    const profiles = open.map(({ key, profile, shardId }) => ({
      profile, ...(shardId !== undefined ? { shard: shardId } : {}), memoryMb: memoryOf(key), processes: sample.trees.get(key)?.processes ?? 0
    }));
    return {
      level: this.level, ratio: sample.ratio, browserMb: sample.browserMb, budgetMb: this.settings.maxBrowserMemoryMb,
      hostTotalMb: sample.host.totalMb, hostAvailableMb: sample.host.availableMb, appMb: memoryOf('app'), sampledAt: sample.at, profiles,
      shards: (this.shards?.workers() ?? []).map(({ shardId }) => ({ id: shardId, memoryMb: profiles.reduce((sum, row) => sum + (row.shard === shardId ? row.memoryMb : 0), memoryOf(`shard:${shardId}`)) })),
      parkedTabs: this.parkedTabs, parkedProfiles: this.parkedProfiles
    };
  }
}

/**
 * Park one idle agent tab. Its page is asked for unsaved input first. The last tab of an external browser takes the
 * browser with it, so there the whole profile is parked, which keeps its session cookies.
 */
export async function parkIdleTab(s: RuntimeState, id: number, minIdleMs: number, tasksChecked = false): Promise<boolean> {
  const options = { minIdleMs, tasksChecked };
  if (tabLease(s, id, options) || await hasUnsavedInput(s, [id])) return false;
  const page = s.pages.get(id);
  const profile = await s.profileOf(id);
  if (page && s.externalEngines.has(page) && parkableTabs(s, profile).length === 1) {
    await parkUnleasedProfile(s, profile, options);
    return true;
  }
  return Boolean(await parkSingleTab(s, id, minIdleMs, () => !tabLease(s, id, options) && !s.pendingClose.has(id)));
}
