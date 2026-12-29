import { z } from 'zod';
import type { TableFormat } from '../../core/tableExport.js';
import { usage, WaymarkError } from '../../errors.js';
import { ScheduleError, ScheduleRefused } from '../../schedules/plan.js';
import { invalidField } from '../../schedules/service.js';
import type { ScheduleService } from '../../schedules/service.js';
import { COLLECTED_KINDS } from '../../ecosystem/collect/service.js';
import { existingRecipes } from '../../ecosystem/recipes/service.js';
import { saveTable, tableFormat } from '../tables.js';
import { runExamples } from '../toolArguments.js';
import type { ToolContext } from './context.js';

const EXAMPLE = { name: 'Daily check', url: 'https://example.com', when: 'every day at 9:00' };

function recipeService(runtime: ToolContext['runtime']) {
  const service = existingRecipes(runtime);
  if (!service) throw new WaymarkError('UNSUPPORTED', 'Recipes are not available in this Waymark.');
  return service;
}

/** One run. What fills a file of its own does not fill the context of an agent: it gets the beginning, and how to get the rest. */
function runResult(service: ScheduleService, id: string, run: unknown) {
  const record = service.runOf(id, run, { whole: false });
  if (record.resultBytes === undefined) return record;
  return { ...record, next: record.cleared ? `result is the beginning of ${record.resultBytes} bytes. The rest was removed on ${record.cleared.at}: schedules.resultRetentionDays was ${record.cleared.days}.`
    : `result is the beginning of ${record.resultBytes} bytes. format: "json" saves all of it as a file.` };
}

/** A run of a recipe that no schedule started, or all it read as a file. */
async function recipeResult(runtime: ToolContext['runtime'], run: string, format: TableFormat | undefined) {
  const recipes = recipeService(runtime);
  return format ? await saveTable(runtime, recipes.exported(run, format), 'recipes') : recipes.told(run);
}

const collectedSchema = z.strictObject({ kind: z.enum(COLLECTED_KINDS).optional(), text: z.string().or(z.array(z.string())).optional(), of: z.string().optional(), since: z.string().optional(), limit: z.number().int().min(1).optional() });
/** What the strategies have read, site by site, or as one file. */
async function collected(runtime: ToolContext['runtime'], { sites, plan, format }: { sites?: string[]; plan?: unknown; format?: TableFormat }) {
  const { collecting } = recipeService(runtime), asked = collectedSchema.parse(plan ?? {});
  if (format) return saveTable(runtime, collecting.exported({ ...asked, ...(sites ? { site: sites } : {}) }, format), 'collected');
  return { rows: (sites ?? [undefined]).flatMap(site => collecting.search({ limit: 50, ...asked, ...(site ? { site } : {}) })) };
}

/** `run {plan: {recipe: {id, inputs}, profile}}` without an id: the recipe runs once now, up to its draft (#94). */
async function runRecipeOnce(runtime: ToolContext['runtime'], plan: Record<string, unknown>) {
  const recipe = plan.recipe as { id?: unknown; inputs?: unknown; again?: unknown }, minutes = plan.limitMinutes as number | undefined;
  if (typeof recipe.id !== 'string') throw usage('plan.recipe needs the id of an installed recipe; plugins plaza_search lists them.', { action: 'run', plan: { recipe: { id: 'creators.works-tracker', inputs: {} } } });
  const { run, done } = await recipeService(runtime).start(recipe.id, { inputs: (recipe.inputs ?? {}) as Record<string, unknown>, profile: typeof plan.profile === 'string' ? plan.profile : undefined, again: recipe.again === true, limitMinutes: minutes }, { person: false, label: 'mcp', via: 'agent' });
  const finished = await Promise.race([done, new Promise<undefined>(resolve => { (setTimeout(resolve, 50_000) as unknown as NodeJS.Timeout).unref(); })]);
  return finished ? recipeService(runtime).told(finished.run) : { ...run, status: 'running', next: `It goes on by itself. schedules {"action": "run_result", "run": "${run.run}"} shows its receipt.` };
}

export function registerSchedules({ server, runtime, wrap, schedules }: ToolContext) {
  server.registerTool('schedules', {
    description: 'Visits and modules Waymark runs itself. list: plans and choices. tidy: suggestions only; changes nothing. create {plan}, edit {id, plan}, enable, disable, run, remove (trash), restore. runs {id}, run_result {id, run}; format saves a file; review {id, run, decision}. Ready-made strategies watch hot lists, accounts, words, prices and pages: run {plan: {recipe: {id: "watch.accounts", inputs}}}; plugins plaza_search {name: "watch."} lists them. collected {sites, plan: {kind: "lists", text, of, since}}: what they read, with format as a file. pace {sites, profile}: when each may be visited next. Groups: pool {pool, enable}, track, tracks, track_result {id, round}.',
    inputSchema: {
      action: z.enum(['list', 'tidy', 'create', 'edit', 'enable', 'disable', 'run', 'remove', 'restore', 'pace', 'runs', 'run_result', 'review', 'pool', 'track', 'tracks', 'track_result', 'collected']).optional(),
      id: z.string().optional(),
      plan: z.record(z.string(), z.unknown()).optional().describe("name, when, and url (optional script, profile, instruction), module or items [{name, url}] with visits. when is a sentence: weekdays at 9; in 2 hours; after 'Prices'; new *.xlsx in D:/in. Optional enabled, timezone. edit: revision too, or when alone."),
      run: z.string().optional(), format: tableFormat, decision: z.enum(['adopt', 'reject']).optional(),
      pool: z.record(z.string(), z.unknown()).optional(), enable: z.boolean().optional(),
      sites: z.array(z.string()).optional(), profile: z.string().optional(),
      track: z.record(z.string(), z.unknown()).optional(), round: z.number().optional()
    }
  }, wrap('schedules', async args => {
    const service = schedules?.();
    if (!service) throw new WaymarkError('UNSUPPORTED', 'Schedule storage is not available in this Waymark.');
    const action = args.action ?? 'list';
    const id = () => { if (!args.id) throw usage(`schedules ${action} needs id.`, { action: 'list' }); return args.id as string; };
    const exported = (plan: string, run?: string) => { const { file, profile } = service.exported(plan, args.format, run); return saveTable(runtime, file, 'schedules', profile); };
    try {
      switch (action) {
        case 'tidy': return await service.tidy();
        case 'create': return await service.save(args.plan ?? {});
        case 'edit': return await service.save(args.plan ?? {}, id());
        case 'enable': case 'disable': return await service.enable(id(), action === 'enable');
        case 'run':
          if (args.id === undefined && args.plan?.recipe) return await runRecipeOnce(runtime, args.plan);
          if (!args.id) throw usage('schedules run needs id for a schedule, or plan.recipe with id and inputs for one run.', runExamples);
          return service.run(args.id);
        case 'remove': return service.remove(id());
        case 'restore': return service.restore(id());
        case 'pace': return service.pace({ sites: args.sites, profile: args.profile });
        case 'runs': return args.format ? await exported(id()) : service.runs(id());
        case 'run_result': return args.id === undefined && args.run ? await recipeResult(runtime, args.run, args.format) : args.format ? await exported(id(), args.run ?? '') : runResult(service, id(), args.run);
        case 'review': return service.review(id(), { run: args.run, decision: args.decision });
        case 'pool': return await service.pool({ pool: args.pool, ...(args.enable === undefined ? {} : { enable: args.enable }) });
        case 'collected': return await collected(runtime, args);
        case 'track': return service.track(args.track);
        case 'tracks': return service.tracks();
        case 'track_result': return service.trackResult(id(), args.round);
        default: return await service.list();
      }
    } catch (error) {
      if (error instanceof z.ZodError) throw usage(invalidField(error), { action: 'create', plan: EXAMPLE });
      if (error instanceof ScheduleRefused) throw new WaymarkError('USAGE', error.message, { ...error.told, reason: error.code });
      if (error instanceof ScheduleError) throw usage(error.message);
      throw error;
    }
  }));
}
