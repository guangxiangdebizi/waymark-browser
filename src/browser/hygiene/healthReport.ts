import { runtimeBuildInfo } from '../../core/buildInfo.js';
import type { SecretsHealth } from '../../core/secrets/SecretStore.js';
import type { MemoryReport } from './MemoryGovernor.js';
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
  /** Its worker and all its browsers (#100). */
  memoryMb?: number;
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
  /** Memory pressure and what each profile's browser uses (#100); absent when it could not be measured. */
  memory?: Omit<MemoryReport, 'shards'>;
  /** How stored passwords and sessions are protected (#113). */
  secrets?: SecretsHealth;
  /** External browsers that owe an answer for a second or more; after `browserSilentMs` they are ended (#224). */
  unresponsive?: SilentBrowser[];
  source: 'app-metrics' | 'cdp';
}

export interface SilentBrowser { profile: string; engine: string; silentMs: number }

export interface HealthInputs {
  unresponsive?: SilentBrowser[];
  degraded: boolean;
  busy: number;
  livePages: number;
  monitor: SelfHealthMonitor;
  census: TargetCensus;
  shards: ShardHealthSummary[];
  reconciler: ReconcilerStats;
  memory?: MemoryReport;
  secrets?: SecretsHealth;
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
  const { shards: memoryOfShards, ...rest } = input.memory ?? {};
  const memory = input.memory && rest as Omit<MemoryReport, 'shards'>;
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
    shards: memoryOfShards ? input.shards.map(shard => ({ ...shard, memoryMb: memoryOfShards.find(item => item.id === shard.id)?.memoryMb })) : input.shards,
    reconciler: { ...input.reconciler },
    ...(memory ? { memory } : {}),
    ...(input.secrets ? { secrets: input.secrets } : {}),
    ...(input.unresponsive?.length ? { unresponsive: input.unresponsive } : {}),
    source: metrics ? 'app-metrics' : 'cdp'
  };
}
