import { dirname, join, relative, resolve } from 'node:path';
import { listLedgerSegments } from '../audit/AuditWriter.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { inventory } from '../core/files.js';
import { LastCount } from '../core/lastCount.js';

export interface Space { screenshots: number; screenshotsBytes: number; recordings: number; recordingsBytes: number; audit: number; auditBytes: number; resultsBytes: number; answersBytes: number; total: number; totalBytes: number; historyDays: number }
interface Kept { audit: Pick<AuditLog, 'root'>; taskSettings: { historyDays: number } }

export const taskFolderOf = (runtime: Pick<Kept, 'audit'>, taskDirectory?: string) => resolve(taskDirectory ?? join(dirname(runtime.audit.root), 'tasks'));

async function count({ audit: { root }, taskSettings }: Kept, taskRoot: string): Promise<Space> {
  const total = async (...paths: string[]) => (await Promise.all(paths.map(inventory))).flat().reduce((sum, item) => sum + item.bytes, 0);
  const taskFiles = await inventory(taskRoot), isResult = ({ path }: { path: string }) => /^schedules-[^\\/]*-files[\\/]/.test(relative(taskRoot, path));
  const bytesOf = (files: Array<{ bytes: number }>) => files.reduce((sum, item) => sum + item.bytes, 0);
  const results = bytesOf(taskFiles.filter(isResult)), tasks = bytesOf(taskFiles) - results;
  const [screenshots, recordings, ledger, answers] = await Promise.all([
    total(join(root, 'screens')), total(join(root, 'recordings')), total(...listLedgerSegments(root), join(root, 'snapshots')), total(join(dirname(root), 'collected', 'raw'))
  ]), audit = ledger + tasks, all = screenshots + recordings + audit + results + answers;
  return { screenshots, screenshotsBytes: screenshots, recordings, recordingsBytes: recordings, audit, auditBytes: audit, resultsBytes: results, answersBytes: answers,
    total: all, totalBytes: all, historyDays: taskSettings.historyDays };
}

const counts = new WeakMap<object, LastCount<Space>>();
/** What history, pictures and results take up on the disk. One count for whoever asks: the console, and an AI that is asked about it. */
export function spaceOf(runtime: Kept, taskRoot: string): LastCount<Space> {
  let space = counts.get(runtime);
  if (!space) counts.set(runtime, space = new LastCount(() => count(runtime, taskRoot)));
  return space;
}
