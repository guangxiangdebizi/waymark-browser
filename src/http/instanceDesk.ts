import { freemem, totalmem } from 'node:os';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import type { InstanceDesk } from '../mcp/tools/context.js';
import { spaceOf } from '../tasks/space.js';
import { restartBlockers, type RestartServices } from './lifecycleApi.js';
import type { AppConfig } from '../types.js';
import type { SettingsDesk } from './settingsApi.js';
import type { UpdatesDesk } from './updatesApi.js';

const MB = (bytes: number) => Math.round(bytes / 1_048_576);

/** What the console shows of this Waymark as a whole, for an AI that is asked how it is or to set something (#423). */
export function instanceDesk(services: RestartServices & { config: AppConfig; settings: SettingsDesk; updates: UpdatesDesk }): InstanceDesk {
  const { config, runtime, settings, updates } = services;
  return {
    settings, updates,
    space: () => { const { found, ...count } = spaceOf(runtime, config).ask(); return { ...found, ...count }; },
    status: async () => ({
      version: runtimeBuildInfo().version, mode: config.mode ?? 'server', upMinutes: Math.round(process.uptime() / 60), console: `http://${config.server.host}:${config.server.port}/home`,
      state: runtime.isPaused() ? 'paused' : runtime.isDegraded() ? 'degraded' : 'running',
      now: { calls: runtime.busyCount(), tabs: runtime.pageCount(), schedules: services.runningSchedules() },
      memory: { waymarkMB: MB(process.memoryUsage().rss), freeMB: MB(freemem()), totalMB: MB(totalmem()) },
      restartWouldCutOff: await restartBlockers(services)
    })
  };
}
