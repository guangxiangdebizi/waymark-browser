import { dirname, join, relative, resolve } from 'node:path';
import { listLedgerSegments } from '../audit/AuditWriter.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { inventory } from '../core/files.js';
import { LastCount } from '../core/lastCount.js';
import type { AppConfig } from '../types.js';

export interface Space { screenshots: number; screenshotsBytes: number; recordings: number; recordingsBytes: number; audit: number; auditBytes: number; runsBytes: number; resultsBytes: number; answersBytes: number; conversationsBytes: number; total: number; totalBytes: number; historyDays: number }
interface Kept { audit: Pick<AuditLog, 'root'>; taskSettings: { historyDays: number } }

async function count({ audit: { root }, taskSettings }: Kept, { taskDirectory, settingsFile }: Pick<AppConfig, 'taskDirectory' | 'settingsFile'>): Promise<Space> {
  const taskRoot = resolve(taskDirectory ?? join(dirname(root), 'tasks'));
  const total = async (...paths: string[]) => (await Promise.all(paths.map(inventory))).flat().reduce((sum, item) => sum + item.bytes, 0);
  const taskFiles = await inventory(taskRoot), named = (what: RegExp) => ({ path }: { path: string }) => what.test(relative(taskRoot, path));
  const bytesOf = (files: Array<{ bytes: number }>) => files.reduce((sum, item) => sum + item.bytes, 0);
  const results = bytesOf(taskFiles.filter(named(/^schedules-[^\\/]*-files[\\/]/))), runs = bytesOf(taskFiles.filter(named(/^schedules-[^\\/]*\.sqlite(?:-\w+)?$/))), tasks = bytesOf(taskFiles) - results - runs;
  const [screenshots, recordings, ledger, answers, conversations] = await Promise.all([
    total(join(root, 'screens')), total(join(root, 'recordings')), total(...listLedgerSegments(root), join(root, 'snapshots')), total(join(dirname(root), 'collected', 'raw')), total(join(settingsFile ? dirname(resolve(settingsFile)) : dirname(root), 'assistant'))
  ]), audit = ledger + tasks, all = screenshots + recordings + audit + runs + results + answers + conversations;
  return { screenshots, screenshotsBytes: screenshots, recordings, recordingsBytes: recordings, audit, auditBytes: audit, runsBytes: runs, resultsBytes: results, answersBytes: answers, conversationsBytes: conversations,
    total: all, totalBytes: all, historyDays: taskSettings.historyDays };
}

const counts = new WeakMap<object, LastCount<Space>>();
/** What history, pictures and results take up on the disk. One count for whoever asks: the console, and an AI that is asked about it. */
export function spaceOf(runtime: Kept, config: Pick<AppConfig, 'taskDirectory' | 'settingsFile'>): LastCount<Space> {
  let space = counts.get(runtime);
  if (!space) counts.set(runtime, space = new LastCount(() => count(runtime, config)));
  return space;
}
