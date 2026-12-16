import type { BrowserContext, Page } from 'playwright-core';
import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import type { HygieneSettings } from '../../core/options.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { parkProfile } from './ProfileParking.js';
import type { SelfHealthMonitor } from './SelfHealthMonitor.js';
import { sweepIdleAndExcessAgentTabs } from './TabEvictor.js';

export type ReconcileTrigger = 'periodic' | 'on-demand' | 'crash' | (string & {});
export interface ReconcilerStats { runs: number; orphansClosed: number; contextsRecycled: number; shardsRestarted: number; tabsEvicted?: number; tabsParked?: number; lastRunAt?: string }
/** What hygiene needs of the engine shards (ShardCoordinator) for stage 3. */
export interface ShardHygienePort {
  renderersByShard(): Array<{ shardId: number; renderers: number; responsive: boolean }>;
  restartShard(shardId: number, reason: string): Promise<void>;
}
export interface TargetCensus { engines: number; pages: number; iframes: number; serviceWorkers: number; sharedWorkers: number; byProfile: Record<string, number> }
export interface ReconcileReport {
  trigger: ReconcileTrigger;
  orphans: Array<{ kind: string; targetId?: string; url: string; profile: string }>;
  pruned: number[];
  evicted?: number[];
  parked?: number[];
  recycled?: string;
  restartedShard?: number;
  census: TargetCensus;
}

interface CdpTarget { targetId: string; type: string; url: string }
/** Browser-internal surfaces are never orphans of ours. */
const INTERNAL_URL = /^(?:devtools|chrome|chrome-extension|chrome-untrusted|edge):\/\//i;
/** Targets that each hold a renderer or worker process of their own (iframes share their page's or are counted apart). */
const RENDERERS = new Set(['page', 'background_page', 'service_worker', 'shared_worker', 'app', 'webview']);
const emptyCensus = (): TargetCensus => ({ engines: 0, pages: 0, iframes: 0, serviceWorkers: 0, sharedWorkers: 0, byProfile: {} });
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

/**
 * Issue #11: every live page and every DevTools page target must be owned (a registered tab), being created, a
 * shell/internal surface, or a registered helper. Each run closes what is not (stage 1), recycles one named profile
 * context that still holds far more renderers than tabs or keeps leaking (stage 2), and restarts only the engine shard
 * that is over its renderer budget or stopped answering (stage 3). Every remedy is a 'system/reconcile' ledger entry.
 */
export class ResourceReconciler {
  readonly stats: ReconcilerStats = { runs: 0, orphansClosed: 0, contextsRecycled: 0, shardsRestarted: 0 };
  shards?: ShardHygienePort;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<ReconcileReport>;
  private readonly firstSeen = new Map<string, number>();
  private readonly pageSeen = new WeakMap<Page, number>();
  private readonly leaks = new Map<string, number>();
  private readonly settled = new WeakMap<Promise<BrowserContext>, BrowserContext>();
  private readonly watched = new WeakSet<Promise<BrowserContext>>();

  constructor(private readonly s: RuntimeState, private readonly monitor: SelfHealthMonitor, private readonly settings: HygieneSettings) {}

  start(): void {
    if (!this.settings.enabled || this.timer || this.settings.reconcileIntervalMs <= 0) return;
    this.timer = setInterval(() => { void this.reconcile('periodic').catch(() => undefined); }, this.settings.reconcileIntervalMs);
    this.timer.unref?.();
  }

  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  /** One run at a time: a caller arriving during a run gets that run's report. */
  reconcile(trigger: ReconcileTrigger = 'periodic'): Promise<ReconcileReport> {
    this.running ??= this.run(trigger).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run(trigger: ReconcileTrigger): Promise<ReconcileReport> {
    const report: ReconcileReport = { trigger, orphans: [], pruned: [], census: emptyCensus() };
    if (this.s.closing || this.s.reconnecting || this.s.lostAt) return report;
    this.stats.runs++;
    this.stats.lastRunAt = new Date().toISOString();
    report.pruned = await this.prune(trigger);
    const swept = await sweepIdleAndExcessAgentTabs(this.s, this.settings, trigger);
    if (swept.evicted.length) {
      report.evicted = swept.evicted;
      this.stats.tabsEvicted = (this.stats.tabsEvicted ?? 0) + swept.evicted.length;
    }
    if (swept.parked.length) {
      report.parked = swept.parked;
      this.stats.tabsParked = (this.stats.tabsParked ?? 0) + swept.parked.length;
    }
    for (const [profile, context] of await this.contexts()) await this.stageOrphans(profile, context, trigger, report);
    report.recycled = await this.stageRecycle(trigger, report.census);
    report.restartedShard = await this.stageShards(trigger);
    for (const [targetId, at] of this.firstSeen) if (Date.now() - at > 10 * 60000) this.firstSeen.delete(targetId);
    return report;
  }

  /** Engine contexts open right now: the default one and every named profile whose launch has finished. */
  private async contexts(): Promise<Array<[string, BrowserContext]>> {
    for (const pending of this.s.profileContexts.values()) {
      if (this.watched.has(pending)) continue;
      this.watched.add(pending);
      pending.then(context => { this.settled.set(pending, context); }, () => undefined);
    }
    await null;
    const list: Array<[string, BrowserContext]> = this.s.context ? [[DEFAULT_PROFILE, this.s.context]] : [];
    for (const [profile, pending] of this.s.profileContexts) {
      const context = this.settled.get(pending);
      if (context) list.push([profile, context]);
    }
    return list;
  }

  private bumpLeak(profile: string): void { this.leaks.set(profile, (this.leaks.get(profile) ?? 0) + 1); }

  private record(detail: Record<string, unknown>, pageId?: number): void {
    try { this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'system/reconcile', status: 'info', ...(pageId !== undefined ? { pageId } : {}), detail }); }
    catch { /* bookkeeping */ }
  }

  /** Entries of tabs that closed or crashed without the runtime hearing of it. */
  private async prune(trigger: ReconcileTrigger): Promise<number[]> {
    const pruned: number[] = [];
    for (const [id, page] of [...this.s.pages]) {
      const crashed = this.s.crashed.has(id);
      if (!page.isClosed() && !crashed) continue;
      const profile = this.s.pageProfiles.get(id) ?? DEFAULT_PROFILE;
      let url = '';
      try { url = page.url(); } catch { /* gone */ }
      if (crashed) { this.bumpLeak(profile); await page.close().catch(() => undefined); }
      this.s.ops.unregister(id);
      pruned.push(id);
      this.record({ stage: 'prune', reason: trigger, kind: crashed ? 'crashed' : 'closed', page: id, profile, url: redactUrl(url) }, id);
    }
    return pruned;
  }

  /** A page is ours if registered, being created, a shell/internal surface, a helper, or an external engine's. */
  private excused(page: Page): boolean {
    const id = this.s.ids.get(page);
    if (id !== undefined && this.s.pages.get(id) === page) return true;
    if (this.s.helperPages.has(page) || this.s.externalEngines.has(page)) return true;
    try { if (!this.s.pageFilter(page)) return true; } catch { return true; }
    return this.s.creatingTabs > 0;
  }

  private aged(key: string, now: number): boolean {
    const seen = this.firstSeen.get(key);
    if (seen === undefined) { this.firstSeen.set(key, now); return this.settings.createGraceMs <= 0; }
    return now - seen >= this.settings.createGraceMs;
  }

  private async stageOrphans(profile: string, context: BrowserContext, trigger: ReconcileTrigger, report: ReconcileReport): Promise<void> {
    report.census.engines++;
    const now = Date.now();
    const pages = context.pages().filter(page => !page.isClosed());
    for (const page of pages) {
      // A persistent context's untouched start page waits to be reused by the profile's first tab (NavigationService.newPage).
      if (this.excused(page) || (pages.length === 1 && page.url() === 'about:blank')) continue;
      if (!this.pageSeen.has(page)) this.pageSeen.set(page, now);
      if (now - this.pageSeen.get(page)! < this.settings.createGraceMs) continue;
      const url = page.url();
      await page.close().catch(() => undefined);
      this.closedOrphan(report, { kind: 'page', url, profile }, trigger);
    }
    if (!this.s.driver) await this.scanTargets(profile, context, pages.filter(page => !page.isClosed()), trigger, report);
  }

  private closedOrphan(report: ReconcileReport, orphan: { kind: string; url: string; profile: string; targetId?: string }, trigger: ReconcileTrigger): void {
    report.orphans.push(orphan);
    this.stats.orphansClosed++;
    this.bumpLeak(orphan.profile);
    this.record({ stage: 'orphan', reason: trigger, kind: orphan.kind, targetId: orphan.targetId, url: redactUrl(orphan.url), profile: orphan.profile });
  }

  /** DevTools targets of one engine, timed (the round trip feeds cdpRttP90Ms); undefined when it cannot be asked. */
  private async targets(context: BrowserContext, pages: Page[]): Promise<{ list: CdpTarget[]; close(id: string): Promise<boolean>; done(): Promise<void> } | undefined> {
    const probe = pages.find(page => !page.isClosed());
    if (!probe || typeof context.newCDPSession !== 'function') return undefined;
    const cdp = await context.newCDPSession(probe).catch(() => undefined);
    if (!cdp) return undefined;
    const sent = performance.now();
    const answer = await cdp.send('Target.getTargets').catch(() => undefined) as { targetInfos?: CdpTarget[] } | undefined;
    this.monitor.recordCdpRtt(performance.now() - sent);
    if (!answer?.targetInfos) { await cdp.detach().catch(() => undefined); return undefined; }
    return {
      list: answer.targetInfos,
      close: async targetId => Boolean((await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined))?.success),
      done: async () => { await cdp.detach().catch(() => undefined); }
    };
  }

  private count(census: TargetCensus, profile: string, target: CdpTarget, delta = 1): void {
    if (target.type === 'page') census.pages += delta;
    else if (target.type === 'iframe') census.iframes += delta;
    else if (target.type === 'service_worker') census.serviceWorkers += delta;
    else if (target.type === 'shared_worker') census.sharedWorkers += delta;
    if (RENDERERS.has(target.type)) census.byProfile[profile] = (census.byProfile[profile] ?? 0) + delta;
  }

  private async scanTargets(profile: string, context: BrowserContext, pages: Page[], trigger: ReconcileTrigger, report: ReconcileReport): Promise<void> {
    const scan = await this.targets(context, pages);
    if (!scan) return;
    try {
      const known = new Set((await Promise.all(pages.map(page => this.s.targetIdOf(page)))).filter(Boolean));
      const origins = new Set(pages.map(page => originOf(page.url())).filter(Boolean));
      const now = Date.now();
      for (const target of scan.list) {
        this.count(report.census, profile, target);
        if (INTERNAL_URL.test(target.url) || known.has(target.targetId) || this.s.creatingTabs > 0) continue;
        const stray = target.type === 'page' || (target.type === 'service_worker' && !origins.has(originOf(target.url)));
        if (!stray || !this.aged(target.targetId, now) || !await scan.close(target.targetId)) continue;
        this.count(report.census, profile, target, -1);
        this.closedOrphan(report, { kind: target.type === 'page' ? 'target' : target.type, targetId: target.targetId, url: target.url, profile }, trigger);
      }
    } finally { await scan.done(); }
  }

  /** Renderer and target counts of every engine of this process, without closing anything (for /api/health). */
  async census(): Promise<TargetCensus> {
    const census = emptyCensus();
    for (const [profile, context] of await this.contexts()) {
      census.engines++;
      const pages = context.pages().filter(page => !page.isClosed());
      const scan = this.s.driver ? undefined : await this.targets(context, pages);
      if (!scan) { census.pages += pages.length; census.byProfile[profile] = (census.byProfile[profile] ?? 0) + pages.length; continue; }
      for (const target of scan.list) this.count(census, profile, target);
      await scan.done();
    }
    return census;
  }

  private livePagesOf(profile: string): number[] {
    return [...this.s.pages].filter(([id, page]) => !page.isClosed() && (this.s.pageProfiles.get(id) ?? DEFAULT_PROFILE) === profile).map(([id]) => id);
  }

  private async stageRecycle(trigger: ReconcileTrigger, census: TargetCensus): Promise<string | undefined> {
    if (this.s.driver) return undefined;
    for (const profile of [...this.s.profileContexts.keys()]) {
      const live = this.livePagesOf(profile);
      const targets = census.byProfile[profile] ?? 0;
      const excess = targets > live.length + this.settings.rendererSlack;
      const leaky = (this.leaks.get(profile) ?? 0) >= this.settings.maxOrphansBeforeRecycle;
      if ((!excess && !leaky) || live.some(id => this.s.held(id))) continue;
      const parked = await parkProfile(this.s, profile);
      this.leaks.delete(profile);
      this.stats.contextsRecycled++;
      this.record({ stage: 'recycle_context', profile, reason: trigger, why: excess ? 'excess_renderers' : 'repeated_leaks', targets, livePages: live.length, parkedTabs: parked.map(tab => tab.id) });
      return profile;
    }
    return undefined;
  }

  private async stageShards(trigger: ReconcileTrigger): Promise<number | undefined> {
    if (!this.shards) return undefined;
    for (const shard of this.shards.renderersByShard()) {
      if (shard.renderers <= this.settings.maxRenderersPerShard && shard.responsive) continue;
      this.record({ stage: 'restart_shard', shardId: shard.shardId, reason: trigger, renderers: shard.renderers, responsive: shard.responsive });
      await this.shards.restartShard(shard.shardId, 'hygiene_stage3');
      this.stats.shardsRestarted++;
      return shard.shardId;
    }
    return undefined;
  }

  /** How many times each profile leaked since its last recycle (diagnostics, tests). */
  leakCounts(): Record<string, number> { return Object.fromEntries(this.leaks); }
}
