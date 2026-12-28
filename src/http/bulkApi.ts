import type { Express, Request, Response } from 'express';
import { runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { errorPayload, WaymarkError } from '../errors.js';
import type { Scheduler } from '../schedules/scheduler.js';
import type { ScheduleService } from '../schedules/service.js';
import { BulkJobs } from '../tasks/BulkJobs.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import { bulkKinds } from './bulkActs.js';
import { callerOf } from './caller.js';

/**
 * One act on several accounts, schedules or tabs (#238):
 *   POST /api/bulk {kind, act, items: [{id, name}], options, look: true}   what would be kept now, and why; nothing is done
 *   POST /api/bulk {kind, act, items, options}   starts, and answers with the job before it is done
 *   GET  /api/bulk                               the job of each kind: at work, or done and not dismissed
 *   POST /api/bulk/:id/undo · /dismiss
 */
export function attachBulkApi(app: Express, { runtime, tasks, schedules, changed }: { runtime: BrowserRuntime; tasks: TaskStore; schedules?: Scheduler & { service: ScheduleService }; changed: () => void }): BulkJobs {
  const state = () => { const found = runtimeStateOf<RuntimeState>(runtime); if (!found) throw new WaymarkError('BROWSER_DEGRADED', 'The browser is not there now.'); return found; };
  const jobs = new BulkJobs(bulkKinds({ runtime, state, tasks, ...(schedules ? { schedules: { scheduler: schedules, service: schedules.service } } : {}) }), changed);
  const answer = (work: (req: Request) => unknown) => async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    // The ledger names whoever asked, for each thing: the work goes on in this context after the answer.
    try { res.json(await runAs(callerOf(req), () => work(req))); }
    catch (error) { res.status(error instanceof WaymarkError ? error.code === 'CONFLICT' ? 409 : 400 : 500).json(errorPayload(error)); }
  };
  app.get('/api/bulk', answer(() => ({ jobs: jobs.list() })));
  app.post('/api/bulk', answer(async ({ body }) => {
    const { kind, act, items, options = {}, look } = (body ?? {}) as { kind?: unknown; act?: unknown; items?: unknown; options?: unknown; look?: unknown };
    if (typeof kind !== 'string' || typeof act !== 'string' || !options || typeof options !== 'object') throw new WaymarkError('USAGE', 'Expected {"kind": "schedules", "act": "pause", "items": [{"id": "…", "name": "…"}]}.');
    if (kind === 'tabs' || kind === 'accounts') await runtime.launch();
    return look === true ? { items: await jobs.look(kind, act, items, options as Record<string, unknown>) } : jobs.start(kind, act, items, options as Record<string, unknown>);
  }));
  app.post('/api/bulk/:id/undo', answer(req => jobs.undo(String(req.params.id))));
  app.post('/api/bulk/:id/dismiss', answer(req => { jobs.dismiss(String(req.params.id)); return { ok: true }; }));
  return jobs;
}
