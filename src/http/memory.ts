import v8 from 'node:v8';
import type { Express } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { TaskStore } from '../tasks/TaskStore.js';

export async function attachMemoryApi(app: Express, runtime: BrowserRuntime, tasks: TaskStore, sessions: { readonly size: number }) {
  // Memory of the runtime process itself, for diagnostics and the memory benchmark.
  if (process.env.WAYMARK_MEMORY_BENCH === '1' && process.versions.electron) {
    const { app: electron, webContents } = await import('electron');
    app.get('/api/memory/benchmark', (_req, res) => {
      const processes = electron.getAppMetrics().map(({ type, memory }) => ({
        type, workingSetKiB: memory.workingSetSize, privateKiB: memory.privateBytes ?? null
      }));
      res.json({ processes, main: process.memoryUsage(), webContents: webContents.getAllWebContents().length, tables: {
        pages: runtime.pageCount(), ownership: runtime.tabOwnership.size, refPages: runtime['refs'].size,
        refs: [...runtime['refs'].values()].reduce((n, refs) => n + refs.size, 0), hashes: runtime['snapshotHashes'].size,
        notices: runtime['notices'].size, idleNotices: runtime['idleNotices'].size, work: runtime['work'].size,
        cdp: runtime['fittedPages'].size, tombstones: runtime['tombstones'].size, sessions: sessions.size,
        tasks: tasks['tasks'].size, bindings: tasks['bindings'].size, groups: tasks['groups'].size,
        recentPages: tasks['recentPage'].size, recentEvents: runtime.audit['recent'].length, auditWindows: runtime.audit['cache'].size
      } });
    });
  }
  app.get('/api/memory', (_req, res) => {
    const usage = process.memoryUsage();
    const toMB = (bytes: number) => Math.round(bytes / 104857.6) / 10;
    res.json({
      pid: process.pid, rssMB: toMB(usage.rss), heapUsedMB: toMB(usage.heapUsed), heapTotalMB: toMB(usage.heapTotal), externalMB: toMB(usage.external), arrayBuffersMB: toMB(usage.arrayBuffers),
      spaces: Object.fromEntries(v8.getHeapSpaceStatistics().map(space => [space.space_name, { sizeMB: toMB(space.space_size), usedMB: toMB(space.space_used_size) }])),
      pages: runtime.pageCount()
    });
  });
}
