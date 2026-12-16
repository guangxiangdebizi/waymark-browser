import { runtimeBuildInfo } from '../../core/buildInfo.js';
import type { ReconcilerStats, TargetCensus } from './ResourceReconciler.js';
import type { LagSummary, ProcessMetric, SelfHealthMonitor } from './SelfHealthMonitor.js';

/** One engine shard in /api/health (ShardCoordinator.health). */
export interface ShardHealthSummary {
  id: number;
  pid?: number;
  state: string;
  pages: number;
  profiles: string[];
  restarts: number;
  renderers: number;
  processCounts?: Record<string, number>;
  eventLoopLagMs?: LagSummary;
  cdpRttP90Ms?: number;
  lastHeartbeatAt?: string;
}

export interface HealthReport {
  ok: boolean;
  version: string;
  appDir: string;
  pid: number;
  startedAt: string;
  degraded: boolean;
  busy: number;
  livePages: number;
  inFlightOpens: number;
  inFlightNavigations: number;
  queuedNavigations: number;
  processCounts: Record<string, number>;
  totalProcesses: number;
  processes: Array<{ type: string; pid?: number; count?: number; workingSetKb?: number; privateKb?: number }>;
  eventLoopLagMs: LagSummary;
  cdpRttP90Ms: number;
  openP90Ms: number;
  perSessionOpenP90Ms: Record<string, number>;
  shards: ShardHealthSummary[];
  reconciler: ReconcilerStats;
  source: 'app-metrics' | 'cdp';
}

export interface HealthInputs {
  degraded: boolean;
  busy: number;
  livePages: number;
  monitor: SelfHealthMonitor;
  census: TargetCensus;
  shards: ShardHealthSummary[];
  reconciler: ReconcilerStats;
}

function countByType(metrics: ProcessMetric[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const metric of metrics) counts[metric.type] = (counts[metric.type] ?? 0) + 1;
  return counts;
}

/** Without Electron's process list: one browser process per engine, one renderer per page target, workers, shards. */
function censusCounts(census: TargetCensus, shards: ShardHealthSummary[]): Record<string, number> {
  const counts: Record<string, number> = { Browser: census.engines, Tab: census.pages };
  if (census.serviceWorkers) counts.ServiceWorker = census.serviceWorkers;
  if (census.sharedWorkers) counts.SharedWorker = census.sharedWorkers;
  for (const shard of shards) {
    counts.Shard = (counts.Shard ?? 0) + 1;
    for (const [type, n] of Object.entries(shard.processCounts ?? {})) counts[type] = (counts[type] ?? 0) + n;
  }
  return counts;
}

/** The body of GET /api/health (issue #11). Electron's app.getAppMetrics() wins when the shell provides it. */
export function buildHealthReport(input: HealthInputs): HealthReport {
  const metrics = input.monitor.appMetrics();
  const processCounts = metrics ? countByType(metrics) : censusCounts(input.census, input.shards);
  if (metrics) for (const shard of input.shards) processCounts.Shard = (processCounts.Shard ?? 0) + 1;
  const processes = metrics
    ? metrics.map(({ type, pid, memory }) => ({ type, pid, workingSetKb: memory?.workingSetSize, privateKb: memory?.privateBytes }))
    : Object.entries(processCounts).map(([type, count]) => ({ type, count }));
  const build = runtimeBuildInfo();
  return {
    ok: !input.degraded,
    ...build,
    degraded: input.degraded,
    busy: input.busy,
    livePages: input.livePages,
    inFlightOpens: input.monitor.inFlightOpens,
    inFlightNavigations: input.monitor.inFlightNavigations,
    queuedNavigations: input.monitor.queuedNavigations,
    processCounts,
    totalProcesses: Object.values(processCounts).reduce((sum, n) => sum + n, 0),
    processes,
    eventLoopLagMs: input.monitor.eventLoopLagMs(),
    cdpRttP90Ms: input.monitor.cdpRttP90Ms(),
    openP90Ms: input.monitor.openP90Ms(),
    perSessionOpenP90Ms: input.monitor.perSessionOpenP90Ms(),
    shards: input.shards,
    reconciler: { ...input.reconciler },
    source: metrics ? 'app-metrics' : 'cdp'
  };
}
