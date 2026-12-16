import { join } from 'node:path';
import { currentActor, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { engineSettings, type EngineSettings, type PageSummary } from '../../core/options.js';
import { fromRoot } from '../../core/paths.js';
import { checkProfile, DEFAULT_PROFILE } from '../../profiles.js';
import type { ShardHealthSummary } from '../hygiene/healthReport.js';
import type { ShardHygienePort } from '../hygiene/ResourceReconciler.js';
import type { SelfHealthMonitor } from '../hygiene/SelfHealthMonitor.js';
import { parsePageRef, type PageRef } from '../PageRef.js';
import type { RuntimeState, ShardPort } from '../session/RuntimeState.js';
import { ProfileShardRouter } from './ProfileShardRouter.js';
import { ShardHost } from './ShardHost.js';
import { plain, type ShardMethod } from './ShardProtocol.js';
import { persistShardSnapshot, ShardTabTable } from './ShardTabTable.js';

const HEARTBEAT_MS = 2000;
export interface ShardCallOptions { write?: boolean; ref?: PageRef; reserve?: boolean; open?: boolean }

/**
 * Issue #10: the control plane in front of N engine shards. This process keeps MCP/HTTP, sessions, ownership, tasks
 * and the one AuditLog; worker processes run the browsers. Profiles are placed on shards disjointly (one shard each,
 * for good), page ids are allocated here so they stay globally unique, and a shard that dies is restarted with its
 * tabs back as lazy tabs under their old ids while every other shard keeps serving.
 */
export class ShardCoordinator implements ShardPort, ShardHygienePort {
  private readonly settings: EngineSettings;
  private readonly hosts = new Map<number, ShardHost>();
  private readonly recovering = new Map<number, Promise<void>>();
  private readonly restarts = new Map<number, number>();
  readonly router = new ProfileShardRouter();
  readonly table: ShardTabTable;
  private started?: Promise<void>;
  private scaling?: Promise<void>;
  private closing = false;

  constructor(private readonly s: RuntimeState, private readonly monitor: SelfHealthMonitor) {
    this.settings = engineSettings(s.config);
    this.table = new ShardTabTable(s);
  }

  isEnabled(): boolean { const shards = this.settings.shards; return shards === 'auto' || (typeof shards === 'number' && shards > 1); }
  /** Desktop: the default profile stays in the Electron shell (shard 0). Headless server: every profile is on workers. */
  ownsDefault(): boolean { return this.isEnabled() && !this.s.driver; }
  private get desktop(): boolean { return Boolean(this.s.driver); }

  start(): Promise<void> {
    if (!this.isEnabled()) return Promise.resolve();
    this.started ??= this.boot();
    return this.started;
  }

  private async boot(): Promise<void> {
    if (this.desktop) this.router.pin(DEFAULT_PROFILE, 0);
    const shards = this.settings.shards;
    const wanted = shards === 'auto' ? (this.s.pages.size > this.settings.maxPagesPerShard ? 2 : 1) : (this.desktop ? Math.max(1, shards - 1) : shards);
    const count = Math.min(Math.max(1, wanted), this.settings.maxShards);
    await Promise.all(Array.from({ length: count }, (_, i) => this.spawn(i + 1)));
  }

  private host(shardId: number): ShardHost {
    const base = fromRoot(this.s.config.browser.userDataDir);
    return new ShardHost(shardId, { shardId, config: plain(this.s.config), baseUserDataDir: base, heartbeatMs: HEARTBEAT_MS }, {
      audit: (_id, event) => { this.s.audit.ingest(event); },
      tabs: (id, tabs) => { if (!this.recovering.has(id)) this.table.apply(id, tabs); },
      health: () => undefined,
      exit: (id, host, detail) => { if (this.hosts.get(id) === host && !this.closing) void this.recover(id, 'crash', detail).catch(() => undefined); }
    }, this.settings.workerTimeoutMs);
  }

  private async spawn(shardId: number): Promise<ShardHost> {
    const host = this.host(shardId);
    this.hosts.set(shardId, host);
    try { await host.start(); }
    catch (error) { if (this.hosts.get(shardId) === host) this.hosts.delete(shardId); throw error; }
    this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'shard.started', status: 'info', detail: { shardId, pid: host.pid, restarts: this.restarts.get(shardId) ?? 0 } });
    return host;
  }

  private workerIds(): number[] { return [...this.hosts.keys()].sort((a, b) => a - b); }

  /** 'auto': one more shard when the shards are full, or the control plane lags, or DevTools round trips are slow. */
  private async maybeScaleUp(): Promise<void> {
    if (this.settings.shards !== 'auto' || this.hosts.size >= this.settings.maxShards) return;
    if (this.scaling) return await this.scaling;
    const cdp = Math.max(this.monitor.cdpRttP90Ms(), ...[...this.hosts.values()].map(host => host.lastHealth?.cdpRttP90Ms ?? 0));
    const full = this.table.tabs.size >= this.hosts.size * this.settings.maxPagesPerShard;
    if (!full && this.monitor.eventLoopLagMs().p90 <= this.settings.scaleUpLagMs && cdp <= this.settings.scaleUpCdpP90Ms) return;
    const next = Math.max(0, ...this.hosts.keys()) + 1;
    this.scaling = this.spawn(next).then(() => undefined, () => undefined).finally(() => { this.scaling = undefined; });
    await this.scaling;
  }

  /** The shard a profile lives on (binding it on first use), or undefined for this process's own engine. */
  async routeProfile(profile: string = DEFAULT_PROFILE): Promise<number | undefined> {
    if (!this.isEnabled()) return undefined;
    const name = checkProfile(this.s.config, profile);
    if (this.desktop && name === DEFAULT_PROFILE) return undefined;
    await this.start();
    const bound = this.router.shardOf(name);
    if (bound !== undefined) return bound === 0 ? undefined : bound;
    // Desktop: a profile that already has tabs in the shell stays there, so it never lives in two engines.
    if (this.desktop && [...this.s.pages].some(([id, page]) => !page.isClosed() && this.s.pageProfiles.get(id) === name)) { this.router.pin(name, 0); return undefined; }
    await this.maybeScaleUp();
    return this.router.assignShard(name, this.table.loads(), this.workerIds());
  }

  /** The shard holding the tab a page reference names (or the caller's current tab), undefined when it is local. */
  async routeRef(ref: PageRef | undefined): Promise<number | undefined> {
    if (!this.isEnabled()) return undefined;
    const actor = currentActor();
    const id = this.pageIdOf(ref, actor);
    if (id !== undefined && this.table.pageToShard.has(id)) return this.table.pageToShard.get(id);
    if (id !== undefined && (this.s.alive(id) || this.s.parked.has(id))) return undefined;
    if (id === undefined && parsePageRef(ref).kind === 'current' && !this.s.tabsOf(actor).length) {
      const mine = this.table.ownedBy(actor);
      if (new Set(mine.map(tab => tab.shardId)).size === 1) return mine[0].shardId;
    }
    return this.ownsDefault() ? await this.routeProfile(DEFAULT_PROFILE) : undefined;
  }

  private pageIdOf(ref: PageRef | undefined, actor: Actor | undefined): number | undefined {
    const parsed = parsePageRef(ref);
    const key = this.s.keyOf(actor);
    if (parsed.kind === 'id') return parsed.id;
    if (parsed.kind === 'opened') return key ? this.s.lastOpened.get(key) : undefined;
    if (parsed.kind === 'active') return this.s.activePage || undefined;
    if (parsed.kind === 'url') {
      const fragment = parsed.fragment.toLowerCase();
      const matches = this.table.ownedBy(actor).filter(tab => tab.url.toLowerCase().includes(fragment));
      return matches.length === 1 ? matches[0].id : undefined;
    }
    return key ? this.s.focus.get(key) : undefined;
  }

  private async ready(shardId: number): Promise<ShardHost> {
    await this.recovering.get(shardId);
    const host = this.hosts.get(shardId);
    if (!host) throw new Error(`Engine shard ${shardId} is not running`);
    await host.ready;
    return host;
  }

  /** Run a runtime method on shard k as the current caller, and mirror the tabs it reports. */
  async call<T>(shardId: number, method: ShardMethod, args: unknown[], options: ShardCallOptions = {}): Promise<T> {
    const host = await this.ready(shardId);
    const actor = currentActor();
    if (options.write) {
      this.s.assertNotPaused();
      const id = this.pageIdOf(options.ref, actor);
      if (id !== undefined && this.table.tabs.has(id)) this.s.writeGuard(id);
    }
    const reserve = options.reserve ? this.s.nextPageId++ : undefined;
    const task = actor?.taskId ? this.s.tasks?.get(actor.taskId) : undefined;
    const answer = await host.call(method, args, actor, reserve, task ? plain(task) : undefined);
    this.table.apply(shardId, answer.tabs, actor);
    this.noteFocus(answer.value, actor, Boolean(options.open));
    return answer.value as T;
  }

  private noteFocus(value: unknown, actor: Actor | undefined, opened: boolean): void {
    const result = value as { pageId?: unknown; page?: unknown; id?: unknown } | undefined;
    const id = [result?.pageId, result?.page, opened ? result?.id : undefined].find((item): item is number => typeof item === 'number');
    if (id === undefined || !this.table.tabs.has(id)) return;
    const key = this.s.keyOf(actor);
    if (key && (!actor?.taskId || this.s.tabOwnership.get(id)?.taskId === actor.taskId)) this.s.focus.set(key, id);
    if (key && opened) this.s.lastOpened.set(key, id);
    if (opened && this.ownsDefault()) this.s.activePage = id;
  }

  /** Every shard, for calls that span them (tabs.close with a filter). */
  async each<T>(method: ShardMethod, args: unknown[]): Promise<Array<{ shardId: number; value?: T; error?: unknown }>> {
    if (!this.isEnabled() || !this.started) return [];
    return await Promise.all(this.workerIds().map(async shardId => {
      try { return { shardId, value: await this.call<T>(shardId, method, args, { write: true }) }; }
      catch (error) { return { shardId, error }; }
    }));
  }

  /** The shards' tabs for tabs lists (NavigationService.listPages adds them to this process's own). */
  summaries(profile?: string): PageSummary[] { return this.table.summaries(profile); }

  counts(into: Map<string, number>): Map<string, number> {
    for (const tab of this.table.tabs.values()) into.set(tab.profile, (into.get(tab.profile) ?? 0) + 1);
    return into;
  }

  /** Crash (or stage 3 restart): bring shard k back and its tabs as lazy tabs with their ids, profiles and openers. */
  private recover(shardId: number, reason: string, exit?: { code: number | null; signal: NodeJS.Signals | null }): Promise<void> {
    const running = this.recovering.get(shardId);
    if (running) return running;
    const records = this.table.snapshot(shardId);
    const work = (async () => {
      this.hosts.get(shardId)!.state = 'recovering';
      if (reason === 'crash') this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'shard.crashed', status: 'warning', detail: { shardId, tabs: records.length, ...exit } });
      try { persistShardSnapshot(this.s.config, join(fromRoot(this.s.config.browser.userDataDir), 'shards', `shard-${shardId}`), records); } catch { /* best effort */ }
      this.restarts.set(shardId, (this.restarts.get(shardId) ?? 0) + 1);
      const host = await this.spawn(shardId);
      const restored = await host.call('restoreLazyTabs', [records], SYSTEM_ACTOR);
      this.table.apply(shardId, restored.tabs);
      this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'shard.recovered', status: 'info', detail: { shardId, reason, restored: restored.value, pid: host.pid } });
    })().finally(() => { this.recovering.delete(shardId); });
    this.recovering.set(shardId, work);
    work.catch(error => this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'shard.recovered', status: 'failure', error: String(error), detail: { shardId, reason } }));
    return work;
  }

  /** Hygiene stage 3: restart only this shard; its tabs come back lazily, other shards are untouched. */
  async restartShard(shardId: number, reason: string): Promise<void> {
    const host = this.hosts.get(shardId);
    if (!host || this.recovering.has(shardId)) return;
    host.state = 'recovering';
    // Heartbeats of the stopping shard are ignored while this runs, so the mirror keeps the tabs to bring back.
    const stopping = host.stop().catch(() => undefined);
    this.recovering.set(shardId, stopping);
    await stopping;
    this.recovering.delete(shardId);
    await this.recover(shardId, reason);
  }

  renderersByShard(): Array<{ shardId: number; renderers: number; responsive: boolean }> {
    const stale = Math.max(HEARTBEAT_MS * 5, this.settings.workerTimeoutMs);
    return [...this.hosts.values()].filter(host => host.state === 'ready').map(host => ({
      shardId: host.shardId, renderers: host.lastHealth?.renderers ?? 0, responsive: Date.now() - host.lastHeartbeat < stale
    }));
  }

  health(): ShardHealthSummary[] {
    return this.workerIds().map(id => {
      const host = this.hosts.get(id)!;
      const health = host.lastHealth;
      return {
        id, pid: host.pid, state: host.state, pages: this.table.idsOf(id).length, profiles: this.router.profilesOf(id),
        restarts: this.restarts.get(id) ?? 0, renderers: health?.renderers ?? 0, processCounts: health?.processCounts,
        eventLoopLagMs: health?.eventLoopLagMs, cdpRttP90Ms: health?.cdpRttP90Ms, lastHeartbeatAt: health?.at
      };
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.hosts.values()].map(host => host.stop().catch(() => undefined)));
    this.hosts.clear();
  }
}
