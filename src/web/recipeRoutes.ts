import type { Express, Request, Response } from 'express';
import { readerZone } from '../core/readerClock.js';
import { z } from 'zod';
import { identify, LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import type { Principal } from '../core/auth/policy.js';
import { COLLECTED_KINDS } from '../ecosystem/collect/service.js';
import { recipesOf, type RecipeActor, type RecipeService } from '../ecosystem/recipes/service.js';
import { WaymarkError } from '../errors.js';
import { TABLE_FORMATS } from '../core/tableExport.js';
import { RunFileAnswer, sendRunFile } from '../http/runFile.js';
import { sendStoredFile } from '../http/storedFile.js';
import { notAPerson } from '../http/safetyApi.js';
import { sendTable } from '../http/tableDownload.js';
import { ScheduleError, ScheduleRefused } from '../schedules/plan.js';
import type { Scheduler } from '../schedules/scheduler.js';
import type { ScheduleService } from '../schedules/service.js';
import { starterOf } from '../schedules/starter.js';
import { revision } from '../schedules/store.js';

/**
 * The recipes' HTTP API (#94), used by the console's automations page and by `waymark recipes`:
 *   GET  /api/recipes?site=&effect=&q=&lang=  recipes on offer and installed, with their words in that language
 *   GET  /api/recipes/:id                      one recipe: its form, phases, permissions, recent runs, the diff of an update
 *   POST /api/recipes/:id/install              a person installs; a caller with a token proposes
 *   POST /api/recipes/:id/run {inputs, profile, grant, again, limitMinutes}    starts a run and answers with its receipt so far
 *   POST /api/recipes/:id/schedule {inputs, profile, when, timezone, limitMinutes, grant, covers}   `when`: a sentence; or time and days, interval, once, after, arrives
 *   GET  /api/recipes/runs?recipe=             receipts, newest first
 *   GET  /api/recipes/runs/:run?format=        one receipt, or all it read as a file; …/screenshots/:file one of its pictures
 *   GET  /api/recipes/collected?kind=&site=&text=&of=&since=&limit=&format=   what the strategies have read up to now, newest first; as a file all of it
 *   POST /api/recipes/runs/:run/stop · /resume {inputs, grant, looked}   one that waits at its draft is given up by stop
 *   POST /api/recipes/schedules/:id/grant {effect: null}   takes a schedule's grant away; {effect, covers, revision, go}: a person gives one, or allows what was changed since (#476); {effect, covers: "run", go}: the run that waits at its draft, and nothing after it (#504)
 *   POST /api/recipes/from-script {script, id, name, inputs, values}   "save as recipe"
 *   POST /api/recipes/inspect {path}, {file, content} or {file, bytes}   reads a script and answers with the draft of an automation; nothing runs
 *   POST /api/recipes/add {draft}              makes it one; a caller with a token proposes
 *   GET  /api/recipes/:id/draft                the draft of a script that was added, to change it
 *   DELETE /api/recipes/:id                    away with it and its schedules; …/removed/:removed/restore {schedules} brings both back
 *   GET  /api/recipes/runs/:run/log            the end of what its programs said; …/files/:name one file they left
 * A grant above draft comes from a person: a caller with an access token (an agent) is refused.
 */
export function mountRecipes(app: Express, deps: { runtime: BrowserRuntime; challenges: ChallengeBroker; principalOf: (req: Request) => Principal; scheduler?: Scheduler & { service?: ScheduleService }; reach?: RecipeService['reach'] }): void {
  const recipes = () => recipesOf(deps.runtime, deps.challenges);
  recipes().reach = deps.reach;
  recipes().useScheduler(deps.scheduler, deps.scheduler?.service);
  /** The command line is the person's. An agent that says there who it is leaves its name on what it allows, runs and installs. */
  const cliName = (req: Request): string => { const caller = starterOf(identify({ headers: req.headers })); return caller.by === 'agent' ? `cli (${caller.name})` : 'cli'; };
  const actor = (req: Request): RecipeActor => {
    const principal = deps.principalOf(req), person = principal.kind !== 'token';
    return { person, label: person ? (req.body?.via === 'cli' ? cliName(req) : 'console') : `token:${principal.name ?? principal.tokenId ?? '?'}`, via: person ? (req.body?.via === 'cli' ? 'cli' : 'console') : 'agent' };
  };
  const handle = (work: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const answer = await runAs(LOCAL_UI_ACTOR, () => work(req, res));
      if (answer !== undefined) res.json(answer);
    } catch (error) {
      const known = error instanceof WaymarkError;
      const status = known && ['ACTION_DENIED', 'ACCESS_DENIED'].includes(error.code) ? 403 : known && error.code === 'CONFLICT' ? 409 : error instanceof ScheduleError ? 409 : 400;
      res.status(status).json({ error: error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') : error instanceof Error ? error.message : String(error), ...(known ? { code: error.code, data: error.data } : error instanceof ScheduleRefused ? error.told : {}) });
    }
  };
  const body = (req: Request) => (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
  const runBody = (req: Request) => ({ inputs: body(req).inputs, profile: body(req).profile, grant: body(req).grant, again: body(req).again === true, looked: body(req).looked, limitMinutes: body(req).limitMinutes });

  app.get('/api/recipes', handle(async req => ({ recipes: recipes().listFor(String(req.query.lang ?? ''), { site: req.query.site as string | undefined, effect: req.query.effect as string | undefined, q: req.query.q as string | undefined }), runs: await recipes().recent(), proposals: actor(req).person ? recipes().mounted.proposals() : [] })));
  const zone = () => readerZone(deps.runtime.getConfig());
  app.get('/api/recipes/runs', handle(async req => ({ timezone: zone(), runs: await recipes().runs({ recipe: req.query.recipe as string | undefined, limit: Math.min(200, Number(req.query.limit) || 50), byHand: req.query.by === 'hand', language: req.query.lang as string | undefined }) })));
  app.get('/api/recipes/runs/:run', handle((req, res) => {
    if (req.query.format === undefined) return recipes().receipt(String(req.params.run));
    sendTable(res, recipes().exported(String(req.params.run), z.enum(TABLE_FORMATS).parse(req.query.format)));
    return undefined;
  }));
  app.get('/api/recipes/collected', handle((req, res) => {
    const text = z.string().or(z.array(z.string())).optional(), { format, ...asked } = z.strictObject({ kind: z.enum(COLLECTED_KINDS).optional(), site: z.string().optional(), text, of: z.string().optional(), since: z.string().optional(), limit: z.coerce.number().int().min(1).optional(), format: z.enum(TABLE_FORMATS).optional() }).parse(req.query);
    if (!format) return { timezone: zone(), rows: recipes().collecting.search(asked) };
    sendTable(res, recipes().collecting.exported(asked, format));
    return undefined;
  }));
  app.get('/api/recipes/runs/:run/screenshots/:file', handle((req, res) => { sendStoredFile(res, recipes().screenshot(String(req.params.run), String(req.params.file))); return undefined; }));
  app.get('/api/recipes/runs/:run/files/:name', handle((req, res) => { const name = String(req.params.name); sendRunFile(res, new RunFileAnswer(recipes().file(String(req.params.run), name), name, req.query.download !== undefined)); return undefined; }));
  app.get('/api/recipes/runs/:run/log', handle(req => recipes().log(String(req.params.run))));
  app.post('/api/recipes/runs/:run/stop', handle(req => recipes().stop(String(req.params.run))));
  app.post('/api/recipes/runs/:run/resume', handle(async req => {
    const record = recipes().journal.get(String(req.params.run));
    return (await recipes().start(record.recipe.id, { ...runBody(req), profile: record.profile, resume: record.id }, actor(req))).run;
  }));
  const allowed = z.object({ effect: z.enum(['publish', 'delete', 'pay']), covers: z.enum(['content', 'any', 'run']).optional(), revision: z.string().length(64).optional(), go: z.uuid().optional() });
  app.post('/api/recipes/schedules/:id/grant', handle(async req => {
    const service = deps.scheduler?.service;
    if (!service) throw new WaymarkError('UNSUPPORTED', 'Schedule storage is not available in this Waymark.');
    const id = String(req.params.id), plan = deps.scheduler!.store.get(id);
    if (!plan.recipe) throw new WaymarkError('USAGE', `Schedule ${id} runs no recipe.`, { reason: 'NOT_A_RECIPE_SCHEDULE' });
    if (body(req).effect) {
      // To say that one has looked takes the console or a terminal, as with every question an agent asks.
      const why = notAPerson(req);
      if (why) throw new WaymarkError('ACTION_DENIED', why, { reason: 'GRANT_BY_PERSON' });
      return await recipes().allow(id, allowed.parse(body(req)), actor(req));
    }
    const { grant: _grant, ...recipe } = plan.recipe;
    // Without its grant a schedule that goes beyond draft cannot stay on: taking the grant away turns it off.
    const enabled = plan.enabled && ['read', 'draft'].includes(plan.recipe.effects);
    return await service.save({ ...plan, enabled, recipe, revision: revision(plan) }, id);
  }));
  app.post('/api/recipes/from-script', handle(req => recipes().fromScript(String(body(req).script ?? ''), { id: body(req).id, name: body(req).name, inputs: body(req).inputs, values: body(req).values }, actor(req))));
  const source = z.object({ path: z.string().max(4000).optional(), file: z.string().max(200).optional(), content: z.string().optional(), bytes: z.base64().optional() });
  app.post('/api/recipes/inspect', handle(req => recipes().mounted.inspect(source.parse(body(req)), actor(req))));
  app.post('/api/recipes/add', handle(req => recipes().mounted.add(body(req).draft, actor(req))));
  app.post('/api/recipes/removed/:removed/restore', handle(req => recipes().mounted.restore(String(req.params.removed), z.array(z.string()).default([]).parse(body(req).schedules), actor(req))));
  app.get('/api/recipes/:id/draft', handle(req => recipes().mounted.draft(String(req.params.id))));
  app.delete('/api/recipes/:id', handle(req => recipes().mounted.remove(String(req.params.id), actor(req))));
  app.get('/api/recipes/:id', handle(async req => ({ ...await recipes().show(String(req.params.id)), timezone: zone() })));
  app.post('/api/recipes/:id/install', handle(req => recipes().install(String(req.params.id), actor(req), typeof body(req).trust === 'string' ? body(req).trust : undefined)));
  app.post('/api/recipes/:id/run', handle(async req => (await recipes().start(String(req.params.id), runBody(req), actor(req))).run));
  app.post('/api/recipes/:id/schedule', handle(req => recipes().schedule(String(req.params.id), { ...body(req) }, actor(req))));
}
