import type { Express, Request, Response } from 'express';
import { isAbsolute, join } from 'node:path';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { AuditLog } from '../audit/AuditLog.js';
import { sealSettings, type createBackup } from '../browser/backup/exporter.js';
import type { restoreBackup } from '../browser/backup/restorer.js';
import { statePlaces, type StateConfig } from '../core/state/inventory.js';
import { inThread } from '../core/thread.js';
import { errorPayload, refusal, WaymarkError } from '../errors.js';
import type { AppConfig } from '../types.js';

/**
 * Backups over HTTP (#116), for the owner only (`admin`, src/core/auth/routePolicy.ts). A backup is written on this
 * machine, to the file asked for or to data/backups. A restore replaces the files the running Waymark holds, so here
 * it only says what it would restore; the restore itself is `waymark restore FILE` once Waymark is stopped.
 *
 * Reading, hashing and packing some GB takes minutes, so both run in a thread of their own (core/thread.ts).
 */
const EXPORTER = new URL('../browser/backup/exporter.js', import.meta.url).href, RESTORER = new URL('../browser/backup/restorer.js', import.meta.url).href;

/** What the thread needs to know of this instance: where things are. */
const whereOf = ({ settingsFile, taskDirectory, profiles, audit, browser, downloads }: AppConfig): StateConfig => structuredClone({
  settingsFile, taskDirectory, profiles, audit: { directory: audit.directory }, browser: { userDataDir: browser.userDataDir, profilesRoot: browser.profilesRoot }, ...(downloads ? { downloads: { directory: downloads.directory } } : {})
}) as StateConfig;

export function attachBackupApi(app: Express, config: AppConfig, audit?: Pick<AuditLog, 'record'>): void {
  // One after the other: a second one for the same file finds the first there.
  let before: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => { const run = before.then(work); before = run.catch(() => undefined); return run; };
  const answer = async (res: Response, work: () => Promise<object>) => {
    try { res.json(await runAs(LOCAL_UI_ACTOR, work)); }
    catch (error) { res.status(error instanceof WaymarkError ? 400 : 500).json(errorPayload(error)); }
  };
  const fileOf = (value: unknown, fallback: () => string): string => {
    if (value === undefined) return fallback();
    if (typeof value !== 'string' || !isAbsolute(value)) throw refusal('backup-file', 'file is the full path of the archive on this computer.');
    return value;
  };
  app.post('/api/backup', (req: Request, res: Response) => answer(res, async () => {
    const body = (req.body ?? {}) as { file?: unknown; passphrase?: unknown };
    const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
    const file = fileOf(body.file, () => join(statePlaces(config).data, 'backups', `waymark-backup-${stamp}.zip`));
    // The settings file belongs to this thread; the other one only reads it.
    sealSettings(config);
    const result = await inTurn(() => inThread<typeof createBackup>(EXPORTER, 'createBackup', whereOf(config), file, typeof body.passphrase === 'string' ? { passphrase: body.passphrase } : {}));
    audit?.record({ action: 'backup.create', status: 'success', detail: { mode: result.mode, entries: result.entries, bytes: result.bytes } });
    return result;
  }));
  app.post('/api/backup/restore', (req: Request, res: Response) => answer(res, async () => {
    const body = (req.body ?? {}) as { file?: unknown; passphrase?: unknown; dryRun?: unknown };
    if (body.dryRun !== true) throw new WaymarkError('USAGE', 'A restore replaces files this running Waymark holds. Stop it (waymark stop), then run waymark restore FILE. With "dryRun": true this says what it would restore.', { reason: 'restore-running' });
    return await inThread<typeof restoreBackup>(RESTORER, 'restoreBackup', whereOf(config), fileOf(body.file, () => { throw refusal('backup-file', 'file is needed.'); }), { dryRun: true, ...(typeof body.passphrase === 'string' ? { passphrase: body.passphrase } : {}) });
  }));
}
