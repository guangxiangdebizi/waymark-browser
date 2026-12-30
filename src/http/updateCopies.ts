import type { Express } from 'express';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_UI_ACTOR } from '../audit/Actor.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { environmentForOthers, waymarkHome } from '../core/instances.js';
import { LastCount } from '../core/lastCount.js';

/** What `waymark tidy --json` says of this computer (cli/src/waymark_browser/tidy.py). */
export interface UpdateCopies {
  removed: Array<{ folder: string; bytes: number }>;
  kept: Array<{ folder: string; why: string }>;
  failed: Array<{ folder: string; why: string }>;
  freedBytes: number;
  keep: { releases: number; backups: number };
  always: { releases: number; backups: number } | null;
  last: { at: string; removed: number; freedBytes: number } | null;
}
export type Tidy = (...words: string[]) => Promise<UpdateCopies | null>;

/** The command line in this release, or the one that the Python here has when a release was set up without it. */
export function commandLine(python: string): Tidy {
  const own = join(runtimeBuildInfo().appDir, 'cli', 'src');
  return (...words) => new Promise((resolve, reject) => {
    execFile(python, ['-m', 'waymark_browser', '--json', 'tidy', ...words], { ...(existsSync(own) ? { cwd: own } : {}), env: { ...environmentForOthers(), PYTHONIOENCODING: 'utf-8' }, windowsHide: true, maxBuffer: Infinity }, (error, out, said) => {
      // It also ends with 1 when something could not be removed, and then says what.
      try { resolve((JSON.parse(out) as { copies: UpdateCopies | null }).copies); } catch { reject(new Error(String(said).trim().split(/\r?\n/).at(-1) || error?.message || 'waymark tidy gave no answer')); }
    });
  });
}

const names = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(name => typeof name === 'string' && /^[\w.+/ -]+$/.test(name) && !name.startsWith('-'));

/**
 * Old versions and the backups that updates made (#482). Which of them something still needs is decided by `waymark tidy`
 * alone, the same for a person at the console, in a terminal and after an update. Only what the person was shown goes.
 */
export function attachUpdateCopies(app: Express, audit: Pick<AuditLog, 'record'>, tidy: Tidy, home = waymarkHome()): void {
  const there = () => process.platform === 'win32' && existsSync(join(home, 'releases')), found = new LastCount(async () => { const list = await tidy(); known = undefined; return list; });
  let known: Partial<UpdateCopies> | null | undefined;
  app.get('/api/storage/copies', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!there()) { res.json({ none: true, counting: false }); return; }
    const { found: copies, ...count } = found.ask();
    // A switch that was turned is as it is now, whatever the last list says.
    res.json({ ...copies, ...known, ...count });
  });
  app.post('/api/storage/copies', async (req, res) => {
    const { folders, always } = (req.body ?? {}) as { folders?: unknown; always?: unknown };
    if (folders === undefined ? typeof always !== 'boolean' : !names(folders)) { res.status(400).json({ error: 'Send {"folders": […]}, those that were shown, or {"always": true|false}.' }); return; }
    if (!there()) { res.status(404).json({ error: 'No update has left anything on this computer.' }); return; }
    try {
      const done = names(folders) ? await tidy('--yes', ...folders.map(name => `--only=${name}`)) : await tidy('--no-list', always ? '--always' : '--never');
      if (names(folders)) audit.record({ actor: LOCAL_UI_ACTOR, action: 'storage.copies', status: done?.failed.length ? 'warning' : 'success', detail: { removed: done?.removed.length ?? 0, freedBytes: done?.freedBytes ?? 0, failed: done?.failed.length ?? 0 } });
      if (always !== undefined) known = done;
      res.json({ ...done });
      if (names(folders)) void found.now().catch(() => undefined);
    } catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : String(error) }); }
  });
}
