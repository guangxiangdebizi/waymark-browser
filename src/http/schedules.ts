import { dirname, join, resolve } from 'node:path';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { runAs, SYSTEM_ACTOR } from '../audit/Actor.js';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { exitsOf, openExits } from '../browser/network/exits.js';
import { markExits } from '../browser/persona/deviceRotation.js';
import { currentNetworkSignature } from '../browser/session/LifecycleState.js';
import { followModulesAtOnce } from '../core/modulesAtOnce.js';
import { collectSettings } from '../core/collectOptions.js';
import { readerZone } from '../core/readerClock.js';
import { scheduleSettings } from '../core/scheduleOptions.js';
import { cadenceOptions } from '../capabilities/providers/SessionCadence.js';
import { instanceId } from '../core/instanceId.js';
import { fromRoot } from '../config.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { pluginsOf } from '../ecosystem/PluginRuntime.js';
import { errorPayload, WaymarkError } from '../errors.js';
import { DEFAULT_PROFILE, isAnonymousProfile, profileSettings } from '../profiles.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import { createBrowserRunner, scriptNames } from '../schedules/browser.js';
import { localAnalyst } from '../schedules/analysis.js';
import { believable } from '../schedules/clockBack.js';
import { FinishedSchedules } from '../schedules/finished.js';
import { checkModule, createModuleRunner, listModules } from '../schedules/module.js';
import { ScheduleError, ScheduleRefused, type PagePlan } from '../schedules/plan.js';
import { paceOf } from '../schedules/pace.js';
import { ResultRetention } from '../schedules/retention.js';
import { Scheduler } from '../schedules/scheduler.js';
import { invalidField, NO_MODULES, scheduleService, type ModuleChoice, type ScheduleService } from '../schedules/service.js';
import { ScheduleStore } from '../schedules/store.js';
import { SitePaced } from '../schedules/visits.js';
import { VisitWatcher } from '../schedules/watch.js';
import { callerOf } from './caller.js';
import { RunFileAnswer, sendRunFile } from './runFile.js';
import { sendTable } from './tableDownload.js';

function route(handler: (req: Request, id: string) => unknown) {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const answer = await runAs(callerOf(req), () => handler(req, String(req.params.id ?? '')));
      if (!sendTable(res, answer) && !sendRunFile(res, answer)) res.json(answer);
    }
    catch (err) {
      if (err instanceof WaymarkError && ['ACCESS_DENIED', 'ACTION_DENIED'].includes(err.code)) res.status(403).json(errorPayload(err));
      else if (err instanceof WaymarkError && err.code === 'USAGE') res.status(409).json(errorPayload(err));
      else if (err instanceof ScheduleError) res.status(409).json({ error: err.message, ...(err instanceof SitePaced ? { code: err.code, retryAfterMs: err.retryAfterMs } : err instanceof ScheduleRefused ? err.told : {}) });
      else if (err instanceof z.ZodError) res.status(400).json({ error: invalidField(err) });
      else res.status(503).json({ error: 'Schedule service unavailable.' });
    }
  };
}

export function mountScheduleRoutes(app: Express, scheduler: Scheduler, scripts: () => Promise<string[]>, now = Date.now, profiles: () => Array<{ name: string; label?: string }> = () => [{ name: 'default' }], modules: ModuleChoice = NO_MODULES, language?: () => string | undefined, zone?: () => string): ScheduleService {
  const service = scheduleService(scheduler, { scripts, profiles, modules, now, language, zone });
  const save = route((req, id) => service.save(req.body, id || undefined));
  app.get('/api/schedules', route(req => service.list({ preview: req.query.preview === '1' })));
  app.get('/api/schedules/tidy', route(() => service.tidy()));
  app.get('/api/pacing', route(req => service.pace({ profile: req.query.profile, sites: req.query.sites })));
  app.get('/api/tracks', route(() => service.tracks()));
  app.post('/api/tracks/pool', route(req => service.pool(req.body)));
  app.post('/api/tracks', route(req => service.track(req.body)));
  app.get('/api/tracks/:id', route((req, id) => service.trackResult(id, req.query.round)));
  app.post('/api/schedules', save);
  // Before the address of a schedule, which would take its name for an id.
  app.post('/api/schedules/when', route(req => service.when(req.body)));
  app.post('/api/jobs', route(req => service.once(req.body)));
  app.post('/api/schedules/:id', save);
  app.get('/api/schedules/:id/runs', route((req, id) => req.query.format === undefined ? service.runs(id) : service.exported(id, req.query.format).file));
  app.get('/api/schedules/:id/runs/:run', route((req, id) => req.query.format === undefined ? service.runOf(id, req.params.run) : service.exported(id, req.query.format, req.params.run).file));
  app.get('/api/schedules/:id/runs/:run/files/:name', route((req, id) => { const name = String(req.params.name); return new RunFileAnswer(service.file(id, req.params.run, name), name, req.query.download === '1'); }));
  app.post('/api/schedules/:id/review', route((req, id) => service.review(id, req.body)));
  app.post('/api/schedules/:id/run', route((req, id) => service.run(id, req.body)));
  app.post('/api/schedules/:id/stop', route((_req, id) => service.stop(id)));
  app.post('/api/schedules/:id/seen', route((_req, id) => service.see(id)));
  app.post('/api/schedules/:id/enabled', route((req, id) => service.enable(id, z.strictObject({ enabled: z.boolean() }).parse(req.body).enabled)));
  app.post('/api/schedules/:id/remove', route((_req, id) => service.remove(id)));
  app.post('/api/schedules/:id/restore', route((_req, id) => service.restore(id)));
  app.post('/api/schedules/:id/purge', route((_req, id) => service.purge(id)));
  return service;
}

export function attachSchedules(app: Express, config: AppConfig, runtime: BrowserRuntime, tasks: TaskStore, challenges: ChallengeBroker) {
  const root = config.taskDirectory ?? resolve(dirname(runtime.audit.root), 'tasks');
  const scope = instanceId(fromRoot(config.browser.userDataDir));
  let store: ScheduleStore;
  const exits = exitsOf(config) ?? openExits(config), cadence = cadenceOptions(config.browser.cadence);
  const exitOf = (plan: Pick<PagePlan, 'url' | 'profile'>) => exits.keyOf(plan.profile ?? DEFAULT_PROFILE, plan.url);
  try { store = new ScheduleStore(join(root, 'schedules-' + scope + '.sqlite'), exitOf); }
  catch {
    console.warn('Schedules disabled: check node:sqlite support and write access to the task directory.');
    app.use(['/api/schedules', '/api/jobs', '/api/tracks', '/api/pacing'], (_req, res) => { res.status(503).json({ error: 'Schedule storage unavailable.' }); });
    return { start() {}, async stop() {}, running: () => 0, service: undefined };
  }
  store.pace = paceOf(cadence);
  store.visits.exits = exits;
  store.visits.isGuest = profile => isAnonymousProfile(runtime.getConfig(), profile);
  // A note that could not be written is written with the next change: a store that is busy must not keep Waymark from starting.
  exits.bind(store.visits.exitMemory(), memory => { try { store.visits.keepExits(memory); } catch { console.warn('The exits last seen could not be written down.'); } });
  markExits(config);
  const plugins = pluginsOf(runtime, challenges).runtime;
  const scheduler = new Scheduler(store, createBrowserRunner(runtime, tasks), localAnalyst(),
    () => !runtime.isPaused() && !runtime.isDegraded(), Date.now, undefined, {}, createModuleRunner(runtime, plugins, tasks), { atOnce: followModulesAtOnce(config) });
  scheduler.note = (action, { id, name, profile, module }, detail, actor) => {
    runtime.audit.record({ ...(actor ? { actor } : {}), action, status: action === 'schedule.run' ? 'info' : 'success', ...(module ? {} : { profile: profile ?? DEFAULT_PROFILE }), detail: { scheduleId: id, name, ...detail } });
  };
  scheduler.believable = believable;
  scheduler.settled = () => !['suspended', 'resuming'].includes(runtime.liveness().state) && currentNetworkSignature() !== '';
  scheduler.pagesAtOnce = () => scheduleSettings(config).pagesAtOnce;
  store.healthHistoryRuns = () => scheduleSettings(config).healthHistoryRuns;
  scheduler.visitorsAtOnce = () => collectSettings(config).atOnce;
  scheduler.programsAtOnce = followModulesAtOnce(config);
  const within = (setting: 'resultRetentionDays' | 'runDays', folder: string, clearFiles: ScheduleStore['clearFiles']) => new ResultRetention({ clearFiles }, () => scheduleSettings(config)[setting], Date.now,
    ({ runs, bytes, days }) => runtime.audit.recordRetention({ folder, removed: runs, freedBytes: bytes, setting: `schedules.${setting}`, limit: days }));
  const old = [within('runDays', 'schedule-runs', (before, _days, _now, goesOn) => store.clearRuns(before, { goesOn })), within('resultRetentionDays', 'schedules', (...of) => store.clearFiles(...of))];
  scheduler.retention = { look: async goesOn => { for (const one of old) await one.look(goesOn); } };
  scheduler.finished = new FinishedSchedules(store, () => scheduleSettings(config).finishedDays, Date.now, (job, days) => scheduler.note('schedule.trash', job, { finished: true, setting: 'schedules.finishedDays', days }, SYSTEM_ACTOR));
  const watch = new VisitWatcher(store, scheduler.pacer, cadence.enforce);
  if (runtime.egressHealth) runtime.egressHealth.visits = watch;
  const service = mountScheduleRoutes(app, scheduler, () => scriptNames(runtime), Date.now, 
    () => [...profileSettings(runtime.getConfig()).profiles.values()].map(({ name, label }) => ({ name, label })),
    { list: () => listModules(plugins), check: id => checkModule(plugins, id) }, () => config.uiLanguage, () => readerZone(config));
  return Object.assign(scheduler, { service });
}
