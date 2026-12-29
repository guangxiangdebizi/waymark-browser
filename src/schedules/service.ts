import { z } from 'zod';
import { assertProfileAccess, profileVisible, restrictedPrincipal } from '../core/auth/access.js';
import { systemTimezone } from '../core/readerClock.js';
import { exportTable, TABLE_FORMATS, type TableFile } from '../core/tableExport.js';
import { createTranslator } from '../i18n.js';
import { DEFAULT_PROFILE } from '../profiles.js';
import { runsTable, type RunReport } from './export.js';
import { NEEDS_SOMEBODY, type HealthReport } from './health.js';
import { HealthBook } from './healthBook.js';
import { runEpochs } from './context.js';
import { tidyOf } from './tidy.js';
import { isItems, isRecipe, planSchema, ScheduleError, type Plan } from './plan.js';
import { PlanInput } from './planInput.js';
import { recipePlans, recipeSaid } from './recipePlans.js';
import { assertRounds, delaysOf } from './rounds.js';
import { saidOf, type Ending, type Reader } from './said.js';
import type { Scheduler } from './scheduler.js';
import { assertPlanAccess, revision } from './store.js';
import { nextSites } from './watch.js';
import { calledBy, sayWhen } from './when.js';
import { poolSchema, trackSchema } from './tracking.js';

/** What a plan may name besides pages: the workflow modules, and whether one may run. */
export interface ModuleChoice { list(): Promise<Array<{ id: string; description: string; trusted: boolean }>>; check(id: string): Promise<void> }
export const NO_MODULES: ModuleChoice = { list: async () => [], check: async () => { throw new ScheduleError('Workflow modules are not available here.'); } };

export interface ScheduleChoices {
  scripts: () => Promise<string[]>;
  profiles: () => Array<{ name: string; label?: string }>;
  modules: ModuleChoice;
  now: () => number;
  /** The language of the interface, which is that of exported tables. */
  language?: () => string | undefined;
  /** The time zone of the person, for a plan that names none. */
  zone?: () => string;
}

/** Whoever reads what is said of a plan. */
const readerOf = ({ language, zone, profiles }: Pick<ScheduleChoices, 'language' | 'zone' | 'profiles'>) => {
  const { t, locale } = createTranslator(language?.()), chosen = zone?.(), labels = new Map(profiles().map(({ name, label }) => [name, label]));
  return (plan: Pick<Plan, 'timezone'>): Reader => ({ t, locale, zone: chosen ?? plan.timezone, profile: name => labels.get(name) || (name === DEFAULT_PROFILE ? t('默认账号') : name) });
};
/** For a list. All of it, with the numbers it rests on, stands with the runs. */
const inShort = ({ state, since, why, whatChanged }: HealthReport) => ({ state, ...(since ? { since } : {}), why, ...(whatChanged ? { whatChanged } : {}) });
const withSaid = <T extends object>(run: T, reader: Reader): T & { said?: string } => { const said = saidOf(run as unknown as Ending, reader); return said ? { ...run, said } : run; };

const siteName = z.string().trim().min(1).max(2048).transform((value, ctx) => {
  const url = /^https?:\/\//i.test(value) ? value : `https://${value}/`;
  if (URL.canParse(url) && !/\s/.test(value)) return url;
  ctx.addIssue({ code: 'custom', message: `"${value.slice(0, 80)}" is neither a site such as example.com nor an address.` });
  return z.NEVER;
});
const paceSchema = z.strictObject({
  profile: z.string().trim().min(1).max(32).optional(),
  sites: z.preprocess(value => typeof value === 'string' ? value.split(',').filter(Boolean) : value, z.array(siteName)).optional()
});

/** A run from outside (`waymark run`): only what is due, and for no longer than this. */
const runSchema = z.strictObject({ due: z.boolean().default(false), minutes: z.number().positive().optional() });
/** A job without a time: everything about when it runs has a value that is never used. */
const jobSchema = z.record(z.string(), z.unknown()).transform(job => ({ name: job.module, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], ...job, enabled: false })).pipe(planSchema);
/** All of a plan but its work. A paused schedule that differs from a job here was planned by somebody, and is left as it is though it has the name of the job. */
const timesOf = ({ name, enabled, url, module, script, profile, limitMinutes, instruction, ...times }: Plan) => JSON.stringify(times);

/** The runs of a plan, or one of them, as a file (#121). `profile`: whose data it is; none for a module, which uses many. */
function exportedRuns(store: Scheduler['store'], language: ScheduleChoices['language'], id: string, format: unknown, run?: unknown): { file: TableFile; profile?: string } {
  const wanted = z.object({ format: z.enum(TABLE_FORMATS) }).parse({ format }).format, plan = store.get(id);
  const { runs, omitted } = run === undefined ? store.exportRuns(id) : { runs: [store.runOf(id, z.uuid().parse(run))], omitted: 0 };
  // Programs read JSON, and they should find the same names whatever language the person has.
  const { t } = createTranslator(wanted === 'json' ? 'en' : language?.());
  const file = exportTable(wanted, runsTable(plan, runs as RunReport[], t, { omitted, single: run !== undefined, epochs: store.epochs(id) }));
  return { file, ...(plan.module === undefined ? { profile: plan.profile ?? DEFAULT_PROFILE } : {}) };
}

type Note = (action: string, id: string, plan: Plan, detail?: Record<string, unknown>) => void;
/** Into the trash, from where a schedule can come back; `purge` is for good. `ofRecipe`: those that go with a recipe. */
const trashActs = (store: Scheduler['store'], note: Note, now: () => number) => ({
  ofRecipe: (recipe: string): Array<{ id: string; plan: Plan }> => store.list().filter(plan => plan.recipe?.id === recipe).map(({ id }) => ({ id, plan: store.get(id) })),
  removeRecipe(recipe: string) {
    const removed = store.trashRecipe(recipe, now());
    for (const { id, plan } of removed) note('schedule.trash', id, plan);
    return removed.map(({ id }) => id);
  },
  remove(id: string) { note('schedule.trash', id, store.trash(id, now())); return { id, trashed: true }; },
  restore(id: string) { note('schedule.restore', id, store.restore(id, now())); return { id, restored: true }; },
  purge(id: string) { note('schedule.purge', id, store.purge(id)); return { id, purged: true }; }
});

/** When a plan runs may be said in a sentence (`when`). The answer says how that was understood, and the next times. */
const planActs = (store: Scheduler['store'], input: PlanInput, validate: (plan: Plan, before?: Plan) => Promise<void>, note: Note, now: () => number) => ({
  async save(body: unknown, id?: string) {
    const old = id ? store.get(id) : undefined, { plan, revision: expected } = input.read(body, id);
    await validate(plan, old);
    const stock = await input.stock(plan, old), kept = isRecipe(plan) ? recipePlans().seal(plan, () => store.recipeInputs()) : plan, saved = store.save(kept, now(), id || undefined, expected, stock);
    note('schedule.save', saved, plan, id ? undefined : { created: true });
    return { id: saved, revision: revision(kept), ...input.told(plan) };
  },
  /** The same for a sentence alone, before anything is saved. */
  when: (body: unknown) => input.preview(body)
});

const trackActs = (store: Scheduler['store'], now: () => number) => ({
  tracks: () => ({ items: store.tracking.list() }),
  track: (body: unknown) => store.tracking.create(trackSchema.parse(body), now()),
  trackResult: (id: string, round: unknown) => store.tracking.result(id, z.coerce.number().int().min(1).parse(round ?? 1), now())
});

/** The plans, each with its time in words and what comes after it, with why one waits or that a run of it was asked for, and what is in the trash. */
async function listOf({ store, waiting, arrivals, isAsked }: Scheduler, preview: boolean, book: HealthBook, reader: ReturnType<typeof readerOf>, now: number) {
  const trash = store.trashed(), plans = store.list({ preview }), nameOf = calledBy(store.names()), followers = new Map<string, Array<{ id: string; name: string }>>();
  for (const { id, name, after } of plans) if (after) followers.set(after.schedule, [...(followers.get(after.schedule) ?? []), { id, name }]);
  // A schedule that rests from its own files waits only until it is due.
  const waitOf = ({ id, nextAt }: typeof plans[number]) => { const files = arrivals.waiting.get(id); return waiting.get(id) ?? (files?.code === 'OWN_FILES' && !nextAt ? undefined : files); };
  const healths = await book.all(plans, reader);
  const tidy = new Map(tidyOf(plans, healths, id => store.editedAt(id), now).map(item => [item.id, item]));
  // A failure is seen until the next one after a success (store.ts), and anything else from the run on with which it began.
  const seen = (id: string, { state, since }: HealthReport) => state !== 'failing' && NEEDS_SOMEBODY.has(state) ? { seen: (store.seenAt(id) ?? 0) >= Date.parse(since!) } : {};
  const compare = store.healthHistoryRuns() > 0;
  const said = (plan: typeof plans[number]) => {
    const health = healths.get(plan.id)!;
    return { ...(plan.last ? { last: withSaid(plan.last, reader(plan)) } : {}), ...seen(plan.id, health),
      ...(compare || ['paused', 'finished', 'failing'].includes(health.state) ? { health: inShort(health) } : {}), tidy: tidy.get(plan.id) };
  };
  return {
    items: plans.map(plan => ({ ...plan, ...said(plan), said: sayWhen(plan, nameOf), ...(followers.has(plan.id) ? { followedBy: followers.get(plan.id) } : {}), ...(plan.recipe ? { recipeSaid: recipeSaid(plan) } : {}), ...(isItems(plan) ? { delays: delaysOf(store, plan) } : {}), ...(waitOf(plan) ? { waiting: waitOf(plan) } : {}), ...(isAsked(plan.id) ? { asked: true } : {}) })),
    ...(trash.length ? { trash } : {})
  };
}

function scheduleResources({ profiles, scripts }: Pick<ScheduleChoices, 'profiles' | 'scripts'>) {
  const visibleProfiles = () => profiles().filter(profile => profileVisible(profile.name));
  const knownProfile = (name?: string) => {
    assertProfileAccess(name ?? DEFAULT_PROFILE);
    const names = visibleProfiles().map(p => p.name);
    if (name !== undefined && !names.includes(name)) throw new ScheduleError(`Unknown profile "${name}". Profiles: ${names.join(', ')}.`);
  };
  const knownScript = async (script?: string) => {
    if (script && !(await scripts()).includes(script)) throw new ScheduleError('Unknown or unsupported script.');
  };
  return { visibleProfiles, knownProfile, knownScript };
}

/** Everything schedules can be asked. HTTP (src/http/schedules.ts) and MCP (src/mcp/tools/schedules.ts) only pass requests on. */
export function scheduleService(scheduler: Scheduler, { scripts, profiles, modules, now, language, zone = systemTimezone }: ScheduleChoices) {
  const { store } = scheduler, input = new PlanInput(store, now, zone);
  const book = new HealthBook((id, runs) => store.facts(id, runs), now, () => store.healthHistoryRuns()), reader = () => readerOf({ language, zone, profiles });
  const note: Note = (action, id, plan, detail) => scheduler.note(action, { ...plan, id }, detail);
  const { visibleProfiles, knownProfile, knownScript } = scheduleResources({ profiles, scripts });
  const validate = async (plan: Plan, before?: Plan) => {
    if (plan.module !== undefined) { assertPlanAccess(plan, 'change'); return await modules.check(plan.module); }
    knownProfile(plan.profile);
    if (isRecipe(plan)) return await recipePlans().check(plan, before);
    if (plan.instruction && !scheduler.analyze) throw new ScheduleError('Configure a local analysis model first.');
    await knownScript(plan.script);
    if (isItems(plan)) assertRounds(store, plan, store.pace, now());
  };
  return {
    /** `preview`: with the beginning of what each last run returned or read (GET /api/schedules?preview=1, the console). */
    list: async ({ preview = false } = {}) => ({ ...await listOf(scheduler, preview, book, reader(), now()), scripts: await scripts(), modules: restrictedPrincipal() ? [] : await modules.list(), profiles: visibleProfiles(), agentReady: !!scheduler.analyze }),
    async tidy() {
      const plans = store.list();
      return { items: tidyOf(plans, await book.all(plans, reader()), id => store.editedAt(id), now()) };
    },
    ...planActs(store, input, validate, note, now),
    async enable(id: string, enabled: boolean) {
      const plan = store.get(id);
      if (enabled) await validate(plan, plan);
      if (JSON.stringify(plan) !== JSON.stringify(store.get(id))) throw new ScheduleError('Schedule changed; refresh.');
      if (plan.enabled !== enabled) { store.save({ ...plan, enabled }, now(), id, revision(plan)); note(enabled ? 'schedule.resume' : 'schedule.pause', id, plan); }
      return { id, enabled };
    },
    /** `due`: as the schedule itself would, so nothing happens when it is not its time or something keeps it off. */
    run(id: string, body: unknown = {}) {
      const { due, minutes } = runSchema.parse(body), boxMs = minutes === undefined ? undefined : minutes * 60_000;
      return due ? scheduler.runDue(id, boxMs).then(started => ({ run: started ?? null })) : { run: scheduler.run(id, true, boxMs) };
    },
    stop: (id: string) => ({ id, stopped: scheduler.stopRun(id) }),
    see(id: string) { store.see(id, now()); return { id, seen: true }; },
    /** The schedule that keeps the runs of a job nobody planned: a module, or a page as a plan names it. It starts nothing by itself. */
    async once(body: unknown) {
      const plan = { ...jobSchema.parse(body), enabled: false }, name = plan.name;
      await validate(plan);
      const before = store.list().find(item => item.name === name && !item.enabled && item.module === plan.module && item.url === plan.url && timesOf(store.get(item.id)) === timesOf(plan));
      return before ? { id: store.save(plan, now(), before.id, before.revision) } : { id: store.save(plan, now()) };
    },
    ...trashActs(store, note, now),
    /** Which of these sites the profile may visit next, and when; of none named, those it was on in the last day. */
    pace(body: unknown) {
      const { profile = DEFAULT_PROFILE, sites } = paceSchema.parse(body), { visits } = store, at = now();
      knownProfile(profile);
      const places = sites?.map(url => store.placeOf({ url, profile })) ?? visits.recent(profile, at);
      return { profile, sites: nextSites(store, scheduler.pacer, places, at).map(({ site, place, readyAt, why }) => ({
        site, readyAt: new Date(readyAt).toISOString(), retryAfterMs: readyAt - at, ...(why ? { why } : {}), exit: visits.exits.idOf(place.exit), ...visits.state(place, at)
      })) };
    },
    runs: (id: string) => {
      const words = reader()(store.get(id)), runs = store.history(id);
      const epochs = runEpochs(runs);
      return { runs: runs.map(run => withSaid({ ...run, epoch: epochs.get(run.run) }, words)) };
    },
    runOf: (id: string, run: unknown, options?: { whole: boolean }) => store.runOf(id, z.uuid().parse(run), options),
    /** A file the run left, for whoever may see the run. */
    file: (id: string, run: unknown, name: string) => store.fileOf(id, z.uuid().parse(run), name),
    exported: (id: string, format: unknown, run?: unknown) => exportedRuns(store, language, id, format, run),
    review(id: string, body: unknown) {
      const { run, decision } = z.strictObject({ run: z.uuid(), decision: z.enum(['adopt', 'reject']) }).parse(body);
      store.review(id, run, decision);
      return { run, decision };
    },
    ...trackActs(store, now),
    async pool(body: unknown) {
      const { pool, enable } = z.strictObject({ pool: poolSchema, enable: z.boolean().default(false) }).parse(body);
      knownProfile(pool.profile);
      await knownScript(pool.script);
      return store.registerPool(pool, now(), !enable);
    }
  };
}
export type ScheduleService = ReturnType<typeof scheduleService>;

export const invalidField = ({ issues: [issue] }: z.ZodError) => 'Invalid schedule field: ' + String(issue?.path[0] ?? 'request')
  + (issue?.code === 'custom' && issue.message !== 'Invalid input' ? `. ${issue.message}` : '');
