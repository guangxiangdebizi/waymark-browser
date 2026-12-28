import { access } from 'node:fs/promises';
import type { Express, Request, RequestHandler, Response } from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { DownloadRecord } from '../browser/Downloads.js';
import { CUT_SHORT } from '../core/arrivingFile.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { restrictedPrincipal } from '../core/auth/access.js';
import { errorPayload, WaymarkError } from '../errors.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import { RunFileAnswer, sendRunFile } from './runFile.js';
import { notAPerson } from './safetyApi.js';

/** `changed` says that the list is another now. `showFile` opens the folder of a file on this computer; a Waymark without a window has none. */
export interface DownloadParts { runtime: BrowserRuntime; tasks: TaskStore; changed: () => void; showFile?: (path: string) => void }

/**
 * The downloads for a person (#292), also while agents are paused:
 *   GET  /api/downloads              the list of `waymark downloads`, and the names of the tasks they came for
 *   GET  /api/downloads/:id/file     the file, only ever to save: some site has sent it, so no page shows it
 *   POST /api/downloads/:id/folder   opens its folder on the computer Waymark runs on
 *   POST /api/downloads/:id/remove
 * Which files a caller sees is decided where they are looked up (PageDownloads). Nothing here opens one.
 */
export function attachDownloadsApi(app: Express, { runtime, tasks, changed, showFile }: DownloadParts): void {
  const state = runtimeStateOf<RuntimeState>(runtime);
  if (state) state.downloads.onChange = changed;
  const files = () => { if (!state) throw new WaymarkError('BROWSER_DEGRADED', 'The browser is not there now.'); return state.pageDownloads; };
  /** Work that sends its own answer returns nothing. */
  const answer = (work: (req: Request, res: Response) => Promise<unknown>): RequestHandler => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { const body = await work(req, res); if (body !== undefined) res.json(body); }
    catch (error) {
      const status = error instanceof WaymarkError ? Number(error.data.status) || 409 : /^Unknown download/.test((error as Error).message) ? 404 : 500;
      res.status(status).json(errorPayload(error));
    }
  };
  /** A saved file that is still where it was put; a person may have moved it away meanwhile. */
  const saved = async (id: string): Promise<DownloadRecord & { path: string }> => {
    const record = files().get(id), { path, status } = record;
    if (status !== 'saved' || !path) throw new WaymarkError('CONFLICT', `${record.name} is not handed out: ${status === 'running' ? 'it is still arriving' : record.note ?? status}.`, { reason: status });
    await access(path).catch(() => { throw new WaymarkError('CONFLICT', `${record.name} is not where Waymark put it.`, { reason: 'gone', status: 404 }); });
    return { ...record, path };
  };
  const person = (work: (id: string) => Promise<unknown>) => answer(async (req, res) => {
    const refusal = notAPerson(req);
    if (refusal) { res.status(403).json({ error: refusal, code: 'ACCESS_DENIED' }); return; }
    return await runAs(LOCAL_UI_ACTOR, () => work(String(req.params.id)));
  });

  app.get('/api/downloads', answer(async () => {
    const list = await files().list(), named = new Set(list.flatMap(({ taskId }) => taskId ?? []));
    // What a task is called belongs to no single profile (docs/access.md).
    const known = restrictedPrincipal() ? [] : [...named].flatMap(id => { const task = tasks.get(id); return task ? [{ id, name: task.name, client: task.client }] : []; });
    // `stopped`: the note says what the page can say in the person's language.
    return { folder: Boolean(showFile), files: list.map(file => file.note === CUT_SHORT ? { ...file, stopped: true } : file), tasks: known };
  }));
  app.get('/api/downloads/:id/file', answer(async (req, res) => { const { path, name } = await saved(String(req.params.id)); sendRunFile(res, new RunFileAnswer(path, name, true)); }));
  app.post('/api/downloads/:id/folder', person(async id => {
    if (!showFile) throw new WaymarkError('CONFLICT', 'This Waymark has no window, so it cannot open a folder. Save a copy instead.', { reason: 'no-window' });
    showFile((await saved(id)).path);
    return { ok: true };
  }));
  app.post('/api/downloads/:id/remove', person(id => files().remove(id)));
}
