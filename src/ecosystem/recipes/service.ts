import { mkdirSync, readFileSync } from 'node:fs';
import { readerZone } from '../../core/readerClock.js';
import { dirname, join } from 'node:path';
import { currentActor } from '../../audit/Actor.js';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import type { DeclarativeScript } from '../../browser/scripts/script.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { assertAccess, assertProfileAccess, profileVisible } from '../../core/auth/access.js';
import { compareVersions, packageHash, parseManifest, type PackageManifest } from '../../core/plaza/manifest.js';
import { BUILTIN_RECIPES } from '../../core/plaza/builtinPacks.js';
import { canonical, collectStepOf, effectRank, fillDeep, highestEffect, isFullPath, needsGrant, onlyPrograms, programsOf, RECIPE_EFFECTS, secretInputs, validateInputs, type CollectStep, type InputValues, type Recipe, type RecipeEffect } from '../../core/plaza/recipe.js';
import { routesFor, siteName, type SitePackRef } from '../../core/plaza/sitePack.js';
import { InputSecrets } from '../../core/secrets/inputSecrets.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { exportTable, type TableFile, type TableFormat } from '../../core/tableExport.js';
import { WaymarkError } from '../../errors.js';
import { createTranslator } from '../../i18n.js';
import { checkProfile, DEFAULT_PROFILE } from '../../profiles.js';
import type { Draft, Held } from '../../schedules/held.js';
import type { Grant, Plan, RecipeJob, RecipePlan } from '../../schedules/plan.js';
import { OCCASIONS, RunEnded, ScheduleError, ScheduleRefused } from '../../schedules/plan.js';
import { runsTable, type RunReport } from '../../schedules/export.js';
import { RecipeFailure, useRecipePlans, waitingRun } from '../../schedules/recipePlans.js';
import { whyOfRecipe } from '../../schedules/why.js';
import { cut, inBlocks, previewOf, type Block, type Size } from '../../schedules/results.js';
import type { Scheduler } from '../../schedules/scheduler.js';
import type { ScheduleService } from '../../schedules/service.js';
import { callerIsPerson, starterOf } from '../../schedules/starter.js';
import { revision } from '../../schedules/store.js';
import type { RunTrigger } from '../../schedules/trigger.js';
import { RunVisits } from '../../schedules/visits.js';
import { sampleLogNormalMs } from '../runner.js';
import { ANY_PAGE } from '../../core/plaza/addresses.js';
import { Collecting, type CollectAsk } from '../collect/service.js';
import { boardForm } from '../collect/boards.js';
import { behind } from '../plaza/registry.js';
import { plazaOf, type Plaza } from '../plaza/service.js';
import { MANIFEST_FILE } from '../plaza/sources.js';
import { recipeFromScript, type FromScriptOptions } from './fromScript.js';
import { changedSince, heldFor, isStill, noted, setIn, type Titled } from './grants.js';
import { RecipeJournal, type RunRecord } from './journal.js';
import { MountedScripts } from './mounted.js';
import type { RunProgram } from './program.js';
import { takenForOptions, variableOf } from '../programs/command.js';
import { logEnd } from '../programs/log.js';
import { LOG_FILE, runProgram } from '../programs/run.js';
import { isRecipeManifest, receiptOf, summaryOf, type Receipt, type RecipeSummary } from './receipt.js';
import { RecipeRunner, type RunCollect, type RunOutcome, type RunRequest } from './runner.js';
import { checkPlaces, filledInputs, knownInputs, roomFor } from './triggered.js';
import { leftOf } from './turns.js';
import { pluginsOf } from '../PluginRuntime.js';
import { runtimeDriver, type RecipeGuard } from './runtimeDriver.js';

/**
 * Recipes as people and agents use them (#94 phase 2): list, show, install, run, schedule, runs, resume, and "save as
 * recipe". HTTP (src/web/recipeRoutes.ts), MCP (the plugins and schedules tools) and the CLI only pass requests on.
 * A person grants an effect above draft for one run or one schedule; an agent never can. Installing stays a person's;
 * an agent proposes it in the plaza.
 */

export interface RecipeFilter { site?: string; effect?: string; q?: string }
export interface RecipeActor { person: boolean; label: string; via: RunRecord['trigger'] }
export interface RunBody { inputs?: InputValues; profile?: string; grant?: RecipeEffect; again?: boolean; resume?: string; looked?: { phase: string; happened: boolean }; /** The time for the whole run; without it each phase has its own budget. */ limitMinutes?: number }
/** `when`: a sentence, in place of the fields after it. */
export interface ScheduleBody extends Partial<Pick<Plan, 'name' | 'profile' | 'timezone' | 'limitMinutes' | 'enabled' | 'time' | 'days' | 'interval' | 'once' | 'after' | 'arrives'>> { inputs?: InputValues; when?: string; grant?: 'publish' | 'delete' | 'pay'; /** For what stands here now (left out), or for whatever is put in later. */ covers?: 'content' | 'any' }
/** `revision`: of the schedule as the person saw it. `go`: the run that stopped at its draft for them, which goes on now. `covers: run`: that one is allowed and nothing else, for a schedule without a grant. */
export interface GrantBody { effect: 'publish' | 'delete' | 'pay'; covers?: 'content' | 'any' | 'run'; revision?: string; go?: string }

const asEffect = (value: unknown): RecipeEffect | undefined => typeof value === 'string' && (RECIPE_EFFECTS as readonly string[]).includes(value) ? value as RecipeEffect : undefined;

/** Recipes that ship with Waymark and only read run without anybody installing them. */
const SHIPPED = new Map(BUILTIN_RECIPES.filter(({ automation }) => highestEffect(automation!.recipe!) === 'read').map(manifest => [manifest.id, { manifest, hash: packageHash(manifest, {}) }]));

/** Of a receipt on a page: more than anybody scrolls through. */
const SHOWN: Size = { rows: 200, blocks: 20, fields: 40, text: 4000, cell: 500, bytes: 1024 * 1024 };
/** In the context of an agent. */
const AGENT: Size = { rows: 20, blocks: 4, fields: 16, text: 2000, cell: 240, bytes: 24 * 1024 };

/** The time of a scheduled run for which nobody named one: what its phases have together, and a little to start in. */
const usualMinutes = (recipe: Recipe): number => Math.max(5, Math.ceil(recipe.phases.reduce((sum, phase) => sum + phase.budgetMs, 0) / 60_000));

export class RecipeService {
  readonly journal: RecipeJournal;
  /** Tests drive an offline back office through their own runner here. */
  runner: RecipeRunner;
  /** The recipes of the runs that somebody started by hand and that go on. */
  private readonly byHand: string[] = [];
  runningUnscheduled(): number { return this.byHand.length; }
  /** Reads for the strategies (#330). */
  readonly collecting: Collecting;
  /** Scripts of the person's own. */
  readonly mounted: MountedScripts;
  private readonly secrets: InputSecrets;
  private scheduler?: Scheduler;
  /** The recipe run that each schedule is at now. The schedule learns of it when it ends. */
  private readonly atWork = new Map<string, string>();
  private schedules?: ScheduleService;
  /** The pause after a page before the next one of the same site, as the workflow runner spaces its steps. */
  pause: () => number = () => sampleLogNormalMs();
  /** Hears of every write of a run's journal: the automations page shows the phase. */
  onChange?: (record: RunRecord) => void;

  constructor(private readonly runtime: BrowserRuntime, readonly plaza: Plaza, readonly root: string, challenges: ChallengeBroker, guard?: RecipeGuard) {
    this.journal = new RecipeJournal(join(root, 'runs'));
    this.collecting = new Collecting(runtime, challenges, join(dirname(root), 'collected'), { packs: () => plaza.sitePacks(), ledger: () => this.scheduler?.store.visits });
    this.runner = new RecipeRunner(this.journal, runtimeDriver(runtime, guard), id => plaza.packForRun(id), runtime.audit, (...call) => this.collect(...call), (...call) => this.program(...call));
    this.secrets = new InputSecrets(() => secretsOf(runtime.getConfig()));
    this.mounted = new MountedScripts(plaza, root, () => this.schedules);
    useRecipePlans({ check: (plan, before) => this.checkPlan(plan, before), noted: (plan, before) => noted(plan, before, this.installedManifest(plan.recipe.id).automation!.recipe!), seal: (plan, others) => this.sealed(plan, others), run: (...call) => this.runScheduled(...call), waiting: (run, of) => this.standsAtDraft(run, of), placesOf: ({ recipe: { id } }) => { const recipe = this.installedManifest(id).automation!.recipe!; return collectStepOf(recipe) ? 'visitors' : onlyPrograms(recipe) ? 'programs' : 'pages'; }, room: ({ recipe: { id, inputs } }) => roomFor(this.installedManifest(id).automation!.recipe!, inputs), busy: ({ recipe: { id } }) => this.byHand.includes(id) && onlyPrograms(this.installedManifest(id).automation!.recipe!),
      describe: plan => {
        const { recipe: { id, inputs } } = plan, manifest = this.installedManifest(id), recipe = manifest.automation!.recipe!, titled = this.titledIn(manifest);
        const changed = changedSince(plan, recipe, titled), set = setIn(recipe, inputs, titled);
        return { name: this.nameIn(id), ...this.descriptionOf(manifest, inputs), ...(set.length ? { set } : {}), ...(changed ? { changed } : {}) };
      } });
  }

  /** The one scheduler: its pacer keeps the visits of recipes to the rules of each site and exit, and it runs their schedules. */
  useScheduler(scheduler: Scheduler | undefined, schedules: ScheduleService | undefined): void { this.scheduler = scheduler; this.schedules = schedules; }

  /** What a collecting recipe asks for: its form, filled in. */
  private readonly collect: RunCollect = (step: CollectStep, _inputs, { record, request, visits, deadline, signal, onProgress }) => {
    const asked = askedOf(step), packs = new Set(this.collecting.targets(asked).targets.map(({ pack }) => pack));
    if (record.context) record.context.packs = Object.fromEntries(this.packs().filter(({ id }) => packs.has(id)).map(({ id, version }) => [id, version]));
    return this.collecting.collect({ ...asked, setups: [...(request.schedule ? [request.schedule] : []), record.recipe.id], run: record.id, manual: request.trigger !== 'schedule', deadline, signal, zone: request.zone, visits, onProgress });
  };

  /** Where the programs of a run reach this Waymark, and by what right. The server says so; without one they are on their own. */
  reach?: (ask: { name: string; profiles: string[] | '*'; ttlMs: number }) => { url: string; token?: string; end(): void };

  /** Starts a program for a phase: a file of the package comes from the copy that was compared with its hash a moment ago. */
  private readonly program: RunProgram = async (step, { record, deadline, ...ask }) => {
    const { id, hash } = record.recipe, { registry } = this.plaza, own = registry.entry(id)?.source.own, file = isFullPath(step.run) ? step.run : join(registry.folderOf(id, hash), step.run);
    // A program of the person's own may do what they may; one of somebody else stays in the account of its run.
    const way = this.reach?.({ name: `automation ${id}`, profiles: own ? '*' : [record.profile], ttlMs: Math.max(1, deadline - Date.now()) + 60_000 });
    try {
      const tells = { WAYMARK_JOB: record.id, WAYMARK_PROFILE: record.profile, ...(way ? { WAYMARK_URL: way.url, ...(way.token ? { WAYMARK_TOKEN: way.token } : {}) } : {}) };
      return { ...await runProgram({ ...ask, step, file, tells }), file: step.run };
    } finally { way?.end(); }
  };

  /** What people call a recipe here. */
  private nameIn(id: string, language = this.runtime.getConfig().uiLanguage ?? 'en'): string {
    const manifest = this.shownOf(id), name = manifest.name ?? id;
    return manifest.words?.[language]?.[name] ?? name;
  }

  /** What the fields of its form are called here. */
  private titledIn({ words, automation }: PackageManifest): Titled {
    const said = words?.[this.runtime.getConfig().uiLanguage ?? 'en'], { properties } = automation!.recipe!.inputs;
    return name => { const title = properties[name]?.title ?? name; return said?.[title] ?? title; };
  }

  /** Without the passwords, neither in the inputs nor in what the person saw of them. */
  private sealed(plan: RecipePlan, others: () => InputValues[]): RecipePlan {
    const { recipe } = plan, { grant } = recipe, inputs = this.secrets.seal(recipe.inputs, secretInputs(this.installedManifest(recipe.id).automation!.recipe!.inputs), others);
    return { ...plan, recipe: { ...recipe, inputs, ...(grant?.seen?.inputs === recipe.inputs ? { grant: { ...grant, seen: { ...grant.seen, inputs } } } : {}) } };
  }

  /** What a filled-in form of a collecting recipe is about: accounts, lists, words. */
  private descriptionOf(manifest: PackageManifest, inputs: InputValues) {
    const recipe = manifest.automation!.recipe!, step = collectStepOf(recipe);
    if (!step) return { about: [] };
    const filled = fillDeep(step, { inputs: validateInputs(...knownInputs(recipe.inputs, inputs)), vars: {} });
    return { about: this.collecting.subjects(askedOf(filled)), tell: String(filled.tell) === 'true' };
  }

  /** The name of a set-up nobody named: the strategy, and what it watches. */
  private setupName(manifest: PackageManifest, inputs: InputValues): string {
    const { t } = createTranslator(this.runtime.getConfig().uiLanguage), name = this.nameIn(manifest.id), what = this.descriptionOf(manifest, inputs).about;
    const listed = what.slice(0, 3).map(item => cut(item, 20)).join(t('、'));
    return cut([name, what.length > 3 ? t('{0} 等 {1} 个', [listed, what.length]) : listed].filter(Boolean).join(t('：')), 80);
  }

  private packOrigins(manifest: PackageManifest, packs: SitePackRef[]): string[] {
    const packOf = (id: string) => packs.find(pack => pack.id === id), recipe = manifest.automation!.recipe!, pack = manifest.automation?.pack ? packOf(manifest.automation.pack) : undefined;
    const read = (JSON.stringify(recipe.phases).match(/"pack":"([a-z0-9.-]+)"/g) ?? []).map(item => item.slice(8, -1));
    // A pack named by an input ("{{creator.site}}"): the sites that input lets a person choose.
    for (const [, field] of JSON.stringify(recipe.phases).matchAll(/"pack":"\{\{\s*[A-Za-z]\w*\.(\w+)\s*\}\}"/g)) read.push(...choicesOf(recipe.inputs.properties, field));
    const readFrom = read.flatMap(id => packOf(id.startsWith('site.') ? id : `site.${id}`)?.sitePack.origins ?? []);
    // A collecting recipe goes wherever a pack knows a way for one of its purposes; the first address of a pack is the site.
    const step = collectStepOf(recipe), readers = step ? readersOf(step.posts ? { ...step, purposes: [...step.purposes, 'search.works'] } : step, packs) : [];
    return [...(pack?.sitePack.origins ?? []), ...readFrom, ...readers.flatMap(({ sitePack }) => sitePack.origins.slice(0, 1))];
  }

  /** Recipes on offer and installed, filtered by site, effect or words. */
  list(filter: RecipeFilter = {}): RecipeSummary[] { return this.listed(filter, this.plaza.sitePacks()).map(({ summary }) => summary); }

  /** What an agent has proposed and nobody has allowed is no automation yet: it stands among the proposals (mounted.ts). */
  private waits(id: string): boolean { const { registry } = this.plaza; return !registry.entry(id) && registry.requests().some(({ packageId, status }) => packageId === id && status === 'pending'); }

  private listed(filter: RecipeFilter, packs: SitePackRef[]): Array<{ summary: RecipeSummary; manifest: PackageManifest }> {
    return this.plaza.registry.search(filter.q ?? '').filter(item => isRecipeManifest(item.manifest) && !(item.source.own && this.waits(item.manifest.id))).map(item => {
      const { id } = item.manifest, entry = this.plaza.registry.entry(id), ready = this.shipped(id);
      const manifest = boardForm(ready?.manifest ?? (entry ? this.shownOf(id, () => packs) : item.manifest), () => packs), origins = this.packOrigins(manifest, packs);
      const summary = summaryOf(ready ? { ...item, ...ready, installed: { version: manifest.version, hash: ready.hash }, update: false, ready: true }
        : { ...item, installed: entry ? { version: entry.version, hash: entry.hash, previous: entry.previous?.version } : undefined }, origins, manifest);
      return { summary, manifest };
    }).filter(({ summary: { sites, effects } }) => (!filter.site || sites.some(site => site.includes(filter.site!.toLowerCase()))) && (!filter.effect || effects === filter.effect));
  }

  /** The list as the console shows it: with what each recipe says in the person's language, where its package brings that. */
  listFor(language: string, filter: RecipeFilter = {}): Array<RecipeSummary & { words?: Record<string, string>; places?: string[] }> {
    const packs = this.plaza.sitePacks();
    return this.listed(filter, packs).map(({ summary, manifest: { words, automation } }) => {
      const recipe = automation!.recipe!, step = collectStepOf(recipe);
      // A site among the choices goes by the name its pack has, so a list more is a pack more and no words.
      const sites = step ? choicesOf(recipe.inputs.properties, 'sites').flatMap(site => { const pack = packs.find(({ id }) => id === `site.${site}`); return pack ? [[site, siteName(pack, language)]] : []; }) : [];
      return { ...summary, words: { ...Object.fromEntries(sites), ...words?.[language] }, ...(step ? { places: readersOf(step, packs).filter(({ id }) => id !== ANY_PAGE).map(pack => siteName(pack, language)) } : {}) };
    });
  }

  async show(id: string): Promise<RecipeSummary & { pageNotes: string[]; runs: Receipt[]; diff?: unknown }> {
    const summary = this.list().find(item => item.id === id);
    if (!summary) throw new WaymarkError('USAGE', `There is no recipe ${id}. waymark recipes list shows them.`, { reason: 'RECIPE_UNKNOWN' });
    const offered = this.plaza.registry.find(id)?.manifest ?? this.installedManifest(id);
    const pack = offered.automation?.pack ? this.plaza.sitePack(offered.automation.pack) : undefined;
    return { ...summary, pageNotes: pack?.sitePack.pageNotes ?? [], runs: await this.runs({ recipe: id, limit: 10 }),
      ...(summary.update && summary.installed ? { diff: this.plaza.registry.diff(id) } : {}) };
  }

  /** What ships with Waymark and only reads, unless a person has a version here that is as new. */
  private shipped(id: string): { manifest: PackageManifest; hash: string } | undefined {
    const shipped = SHIPPED.get(id), entry = this.plaza.registry.entry(id);
    return shipped && (!entry || behind(entry, shipped.manifest.version)) ? shipped : undefined;
  }

  /** For a run: read from its copy, and compared with what was installed. */
  private loaded(id: string): { manifest: PackageManifest; hash: string } {
    const { registry } = this.plaza;
    if (this.waits(id)) throw new WaymarkError('ACTION_DENIED', `${id} waits for a person to allow it, in Waymark under Automations. Nothing ran.`, { reason: 'WAITS_FOR_PERSON' });
    const { manifest, hash } = recipeIn(this.shipped(id) ?? this.plaza.registry.load(id));
    return { manifest: boardForm(manifest, this.packs), hash };
  }

  /** The version that would run, for whoever only looks at it. */
  private installedManifest(id: string, packs = this.packs): PackageManifest { return boardForm(recipeIn(this.shipped(id) ?? this.plaza.registry.look(id)).manifest, packs); }
  private readonly packs = () => this.plaza.sitePacks();

  /** The same for a list: of one that was removed, or whose copy is damaged, what is on offer. */
  private shownOf(id: string, packs = this.packs): PackageManifest {
    try { return this.installedManifest(id, packs); } catch (error) {
      const offered = this.plaza.registry.find(id);
      if (offered) return offered.manifest;
      throw error;
    }
  }

  /** A person installs with the permissions it asks for; an agent's request waits for a person in the console. `trust`: the hash of a recipe that runs programs, which the person has looked at. */
  install(id: string, by: RecipeActor, trust?: string) {
    const offered = this.plaza.registry.find(id);
    if (!offered || !isRecipeManifest(offered.manifest)) throw new WaymarkError('USAGE', `There is no recipe ${id} on offer.`, { reason: 'RECIPE_UNKNOWN' });
    if (!by.person) return { pending: true, request: this.plaza.registry.propose(id, { person: false, label: by.label }), next: 'A person approves it in the console, under Automations. Nothing is installed until then.' };
    const permissions = this.list().find(item => item.id === id)!.permissions;
    return this.plaza.registry.install(id, { grant: permissions, trust }, { person: true, label: by.label });
  }

  private request(id: string, body: RunBody, by: RecipeActor): RunRequest {
    const { manifest, hash } = this.loaded(id);
    let profile: string;
    try { profile = checkProfile(this.runtime.getConfig(), body.profile ?? DEFAULT_PROFILE); }
    catch { throw new WaymarkError('USAGE', `There is no profile "${body.profile}". Choose one that is signed in to ${manifest.automation!.recipe!.signIn?.site ?? 'the site'}.`, { reason: 'PROFILE_UNKNOWN' }); }
    assertProfileAccess(profile);
    const grant = body.grant === undefined ? undefined : asEffect(body.grant);
    if (body.grant !== undefined && !grant) throw new WaymarkError('USAGE', `"${body.grant}" is no effect. Effects: ${RECIPE_EFFECTS.join(', ')}.`, { reason: 'RECIPE_GRANT' });
    if (grant && needsGrant(grant) && !by.person) throw new WaymarkError('ACTION_DENIED', `Only a person allows a run to ${grant}: in the console, under Automations, or with waymark recipes run --grant ${grant}. Run it without a grant to stop at the draft.`, { reason: 'GRANT_BY_PERSON' });
    if (body.limitMinutes !== undefined && !(Number.isInteger(body.limitMinutes) && body.limitMinutes >= 1)) throw new WaymarkError('USAGE', 'limitMinutes is a whole number of minutes from 1 up. Nothing ran.', { reason: 'RECIPE_MINUTES' });
    return { manifest, hash, inputs: body.inputs ?? {}, profile, ...(body.limitMinutes ? { deadline: Date.now() + body.limitMinutes * 60_000, extend: true } : {}), ...(grant ? { grant, grantedBy: by.label } : {}), trigger: by.via, by: by.label,
      ...(body.again ? { again: true } : {}), ...(body.resume ? { resume: body.resume } : {}), ...(body.looked ? { looked: body.looked } : {}) };
  }

  /**
   * The schedules' pacer for the visits of a run that nobody scheduled. Like a schedule run by hand, a person's run comes
   * without the gap and in spite of a rest, to see how the site is now; an agent's keeps to the rests and limits of each
   * site and exit. Pages of one run on one site are spaced either way.
   */
  private visits(name: string, signal: AbortSignal, manual: boolean): RunVisits | undefined {
    const scheduler = this.scheduler;
    if (!scheduler) return undefined;
    const { store } = scheduler;
    return new RunVisits({ pacer: scheduler.pacer, ledger: store.visits, now: Date.now, signal, manual, name,
      placeOf: (url, profile) => store.placeOf({ url, profile }), pause: (place, refusal) => store.visits.refused(place, refusal, Date.now()) });
  }

  /** Starts a run and answers once its record is written; the run goes on. */
  async start(id: string, body: RunBody, by: RecipeActor): Promise<{ run: Receipt; done: Promise<Receipt> }> {
    const request = this.request(id, body, by), controller = new AbortController(), visits = this.visits(id, controller.signal, by.person);
    let first: (record: RunRecord) => void = () => undefined;
    const written = new Promise<RunRecord>(resolve => { first = resolve; });
    // A script may run without claiming a page. Keep its restart guard through the last ledger write.
    this.byHand.push(id);
    const done = this.runner.run({ ...request, attended: true, visits: visits && this.paced(visits), signal: controller.signal, onChange: record => { first(record); this.onChange?.(record); } })
      .then(async record => {
        await this.tellSchedule(record, { came: () => this.cameTo(record, request.manifest.automation!.recipe!) });
        return record.programs ? this.receiptIn(record) : receiptOf(record, request.manifest.automation!.recipe);
      })
      .finally(async () => {
        try { await visits?.leave(); }
        finally { this.byHand.splice(this.byHand.indexOf(id), 1); }
      });
    done.catch(() => undefined);
    const record = await Promise.race([written, done]);
    return { run: 'run' in record ? record : receiptOf(record, request.manifest.automation!.recipe), done };
  }

  /** Runs and waits for the end. */
  async run(id: string, body: RunBody, by: RecipeActor): Promise<Receipt> { return await (await this.start(id, body, by)).done; }

  /** Pauses between two pages of one site as a person's: the stay keeps the site for this run, the gap follows it. */
  private paced(visits: RunVisits): RunRequest['visits'] {
    return { enter: (url, profile) => visits.enter(url, profile, this.pause()), refused: (url, profile, reason) => visits.refused(url, profile, reason), done: profile => visits.done(profile) };
  }

  /** The run of a schedule is stopped through its schedule, whose record then says that too, and who did it. It is no failure there. One that waits at its draft is given up. */
  async stop(runId: string): Promise<{ run: string; stopped: boolean }> {
    const record = this.journal.asItIs(runId), schedule = record?.schedule;
    if (record) assertProfileAccess(record.profile);
    if (this.runner.isRunning(runId)) return { run: runId, stopped: Boolean(schedule && this.scheduler?.stopRun(schedule)) || this.runner.stop(runId) };
    const declined = await this.runner.decline(runId);
    if (declined) { this.onChange?.(declined); await this.tellSchedule(declined, { givenUpBy: starterOf(currentActor()) }); }
    return { run: runId, stopped: declined !== undefined };
  }

  /** Where a run waited at its draft for a schedule, that one hears how it ended, whoever saw to it and wherever (#504). It never decides the run. */
  private async tellSchedule({ id, status, recipe }: RunRecord, end: Parameters<Scheduler['wentOn']>[2]): Promise<void> {
    if (status === 'gated' || !needsGrant(recipe.effects)) return;
    try { await this.scheduler?.wentOn(recipe.id, id, status === 'stopped' ? { givenUpBy: end.givenUpBy } : end); }
    catch (error) { console.warn(`[waymark] the schedule of run ${id} was not told how it ended: ${error instanceof Error ? error.message : String(error)}`); }
  }
  private standsAtDraft(run: string, of?: RecipePlan): boolean {
    const record = this.journal.asItIs(run);
    return record?.status === 'gated' && (!of || record.recipe.id === of.recipe.id && isStill(of, this.installedManifest(of.recipe.id).automation!.recipe!, record, []));
  }

  /** The runs in the profiles the caller may use, the newest first. */
  private async visible(recipe?: string): Promise<RunRecord[]> { return (await this.journal.list({ recipe })).filter(({ profile }) => profileVisible(profile)); }

  /** `byHand`: without those of schedules, which have a record of their own. `language`: what a recipe is called in it. */
  async runs({ recipe, limit = 50, byHand = false, language }: { recipe?: string; limit?: number; byHand?: boolean; language?: string } = {}): Promise<Receipt[]> {
    return (await this.visible(recipe)).filter(({ schedule }) => !byHand || !schedule).slice(0, limit).map(record => {
      const receipt = this.receiptIn(record);
      if (language) try { receipt.recipe.name = this.nameIn(record.recipe.id, language); } catch { /* it is gone, and keeps the name it had */ }
      return receipt;
    });
  }

  /** The last runs for the page of automations. What a strategy found by the clock is told with its schedule, and would crowd out what somebody ran by hand. */
  async recent(limit = 20): Promise<Receipt[]> {
    return (await this.visible()).filter(({ status, schedule, report }) => status === 'running' || !schedule || !report).slice(0, limit).map(record => this.receiptIn(record));
  }

  private receiptIn(record: RunRecord): Receipt {
    let about: string[] = [];
    try { about = this.descriptionOf(this.installedManifest(record.recipe.id), record.inputs).about; } catch { /* the recipe is gone, or its form is another one now */ }
    // Somebody may have closed the tab since.
    const page = record.stands?.page, open = page !== undefined && Boolean(this.runtime.pageLocation(page).origin);
    return { ...receiptOf(open ? record : { ...record, stands: undefined }, this.recipeOf(record.recipe.id)), ...(about.length ? { about } : {}), ...(record.programs ? { files: this.journal.filesOf(record).list() } : {}) };
  }

  /** The record of a run, for whoever may use its profile: its inputs, log and files say what was done there. */
  private recordOf(runId: string): RunRecord {
    const record = this.found(runId);
    assertProfileAccess(record.profile);
    return record;
  }

  /** A read may use the schedule run id too, also while the run goes on. Stop and resume still require the recipe run id. */
  private found(runId: string): RunRecord {
    const own = this.journal.asItIs(runId), scheduled = own ? undefined : this.scheduler?.store.scheduledRun(runId);
    if (!scheduled) return own ?? this.journal.get(runId);
    const { plan, status } = scheduled, going = status === 'running', receipt = scheduled.recipeRun ?? (going ? this.atWork.get(plan) : undefined);
    const record = receipt === undefined ? undefined : this.journal.asItIs(receipt);
    if (record) return record;
    throw new WaymarkError('USAGE', `${runId} is a run of schedule ${plan}, and it has no receipt ${going ? 'yet: it is still going' : 'of a recipe'}. waymark schedules runs ${plan} --run ${runId} says how it stands.`, { reason: 'SCHEDULE_RUN', schedule: plan, status });
  }

  /** What a run came to. Of a collecting run its tables too, as far as a page shows them; `exported` has all of it. */
  receipt(runId: string): Receipt & { rowsPreview?: unknown[] } {
    const record = this.recordOf(runId), whole = record.report && this.journal.report(record.id);
    return { ...this.receiptIn(record), ...(whole ? { report: { ...record.report!, ...previewOf(inBlocks(whole), SHOWN) as { summary: string; blocks: Block[] } } } : {}), ...(record.rows && !record.report ? { rowsPreview: this.journal.rows(record.id, 50) } : {}) };
  }

  /** What an agent gets of a run. What a collecting one found comes first, and all it read is a file away. */
  told(runId: string): unknown {
    const receipt = this.receipt(runId), { run, recipe, status, startedAt, endedAt, report, counted, error, next } = receipt;
    if (!report) return receipt;
    return { run, recipe, status, startedAt, endedAt, ...(counted ? { read: counted } : {}), ...previewOf({ summary: report.summary, blocks: report.blocks ?? [] }, AGENT) as object, ...(error ? { error } : {}), ...(next ? { next } : {}), whole: `schedules {"action": "run_result", "run": "${run}", "format": "json"} saves all rows as a file.` };
  }

  /** All that a run read, as a file for other programs. */
  exported(runId: string, format: TableFormat): TableFile {
    const record = this.recordOf(runId), whole = record.report && this.journal.report(record.id), rows = whole || !record.rows ? undefined : this.journal.rows(record.id, Infinity);
    const { t } = createTranslator(format === 'json' ? 'en' : this.runtime.getConfig().uiLanguage), run: RunReport = { run: record.id, at: record.startedAt, status: record.status, trigger: record.trigger === 'schedule' ? 'scheduled' : 'manual', ...(record.report ? { message: record.report.summary } : {}), ...(record.rows ? { rows: record.rows.count } : {}), result: whole ?? { rows } };
    return exportTable(format, runsTable({ name: this.nameIn(record.recipe.id), recipe: record.recipe, timezone: readerZone(this.runtime.getConfig()) }, [run], t, { single: true }));
  }

  screenshot(runId: string, file: string): string { return this.journal.screenshotFile(runId, file); }

  /** A file a program of the run left, by its name. */
  file(runId: string, name: string): string {
    const path = this.journal.filesOf(this.recordOf(runId)).file(name);
    if (!path) throw new WaymarkError('USAGE', `This run left no file "${name}".`, { reason: 'FILE_GONE' });
    return path;
  }

  /** The end of what the programs of a run have said up to now. */
  log(runId: string): { text: string; more: number } { return logEnd(join(this.journal.folderOf(this.recordOf(runId).id), LOG_FILE)) ?? { text: '', more: 0 }; }

  private recipeOf(id: string) {
    try { return this.installedManifest(id).automation!.recipe; } catch { return this.plaza.registry.find(id)?.manifest.automation?.recipe; }
  }

  /** A schedule for a recipe: its version, inputs and profile, and a person's grant when it goes beyond draft. */
  async schedule(id: string, body: ScheduleBody, by: RecipeActor): Promise<unknown> {
    if (!this.schedules) throw new WaymarkError('UNSUPPORTED', 'Schedule storage is not available in this Waymark.', { reason: 'NO_SCHEDULES' });
    const manifest = this.installedManifest(id), recipe = manifest.automation!.recipe!;
    const effects = manifest.automation!.effects as RecipeEffect;
    if (body.grant && !by.person) throw new WaymarkError('ACTION_DENIED', 'Only a person grants a schedule more than draft, in the console or with waymark recipes schedule --grant.', { reason: 'GRANT_BY_PERSON' });
    // Without a word about it, a strategy runs every morning.
    const when = body.when !== undefined ? { when: body.when } : { time: body.time ?? '09:00', days: body.days ?? [1, 2, 3, 4, 5, 6, 7], ...Object.fromEntries(OCCASIONS.filter(way => body[way]).map(way => [way, body[way]])) };
    const plan = {
      name: body.name?.trim() || this.setupName(manifest, body.inputs ?? {}), enabled: body.enabled ?? true, timezone: body.timezone ?? readerZone(this.runtime.getConfig()), ...when, ...(body.profile ? { profile: body.profile } : {}),
      limitMinutes: body.limitMinutes ?? usualMinutes(recipe),
      recipe: { id, version: manifest.version, inputs: body.inputs ?? {}, effects, ...(body.grant ? { grant: { effect: body.grant, by: by.label, at: new Date().toISOString(), covers: body.covers ?? 'content' } } : {}) }
    };
    return await this.schedules.save(plan);
  }

  /** Allowed to go on with one draft, and only with that one: by schedule, the run of the recipe. `grant`: for that run alone, as its schedule has none. */
  private readonly once = new Map<string, { run: string; grant?: Pick<Grant, 'effect' | 'by'> }>();

  /**
   * A person allows a schedule more than a draft, or allows once more what was changed since (#476). One press does for
   * both the grant, which is for what stands there now, and the run that waits at its draft for them.
   */
  async allow(id: string, { effect, covers = 'content', revision: seen, go }: GrantBody, by: RecipeActor): Promise<unknown> {
    if (!this.schedules || !this.scheduler) throw new WaymarkError('UNSUPPORTED', 'Schedule storage is not available in this Waymark.', { reason: 'NO_SCHEDULES' });
    if (!by.person) throw new WaymarkError('ACTION_DENIED', 'Only a person grants a schedule more than draft.', { reason: 'GRANT_BY_PERSON' });
    const { store } = this.scheduler, plan = store.get(id);
    if (!plan.recipe) throw new WaymarkError('USAGE', `Schedule ${id} runs no recipe.`, { reason: 'NOT_A_RECIPE_SCHEDULE' });
    if (seen !== undefined && seen !== revision(plan)) throw new ScheduleRefused('The schedule was changed after you looked at it. Nothing was allowed; look again.', 'CHANGED_SINCE');
    const last = go === undefined ? undefined : store.history(id, 1)[0] as { run: string; status: string; code?: string; held?: Held; recipeRun?: string } | undefined, alone = covers === 'run' && !plan.recipe.grant ? waitingRun(plan, last) : undefined;
    if (covers === 'run' ? !alone : go !== undefined && !(last?.run === go && last.held)) throw new ScheduleRefused('That run waits no longer. Nothing was allowed; look again.', 'CHANGED_SINCE');
    const goOn = () => this.scheduler!.ask(id, { by: 'person', via: by.via === 'cli' ? 'cli' : 'console' });
    if (alone) { this.once.set(id, { run: alone, grant: { effect, by: by.label } }); goOn(); return { id, goesOn: true }; }
    const saved = await this.schedules.save({ ...plan, recipe: { ...plan.recipe, grant: { effect, by: by.label, at: new Date().toISOString(), covers: covers as 'content' | 'any' } }, revision: revision(plan) }, id);
    if (!last?.held) return saved;
    const { open } = last.held, waiting = open && store.scheduledRun(last.run)?.recipeRun, record = waiting ? this.journal.asItIs(waiting) : undefined;
    if (record?.status === 'gated' && isStill(plan as RecipePlan, this.installedManifest(plan.recipe.id).automation!.recipe!, record, open!.map(({ key }) => key))) this.once.set(id, { run: record.id });
    goOn();
    return { ...saved, goesOn: true };
  }

  private async checkPlan(plan: RecipePlan, before?: Plan): Promise<void> {
    let manifest: PackageManifest;
    try { manifest = this.installedManifest(plan.recipe.id); } catch (error) { throw new ScheduleError(`${error instanceof Error ? error.message : error} Install it first, under Automations.`); }
    if (!this.mounted.fits(manifest, plan.recipe.version)) throw new ScheduleError(`The schedule is for ${plan.recipe.id} ${plan.recipe.version}, and ${manifest.version} is installed. Edit the schedule to use ${manifest.version}, or roll the recipe back.`);
    if (manifest.automation!.effects !== plan.recipe.effects) throw new ScheduleError(`${plan.recipe.id} ${manifest.version} goes as far as "${manifest.automation!.effects}", not "${plan.recipe.effects}".`);
    // A scheduled run is Waymark's own work, in which such a program may use every profile, as a module may.
    if (this.plaza.registry.entry(plan.recipe.id)?.source.own && programsOf(manifest.automation!.recipe!).length) assertAccess({ global: true }, { recipe: plan.recipe.id });
    const { inputs } = manifest.automation!.recipe!, passwords = secretInputs(inputs);
    checkPlaces(inputs, plan.recipe.inputs, plan);
    // A password goes to the recipe it was entered for. A plan of another one that names it would hand it to a script nobody meant.
    const [strange] = this.secrets.strange(plan.recipe.inputs, passwords, [before, ...(this.schedules?.ofRecipe(plan.recipe.id) ?? []).map(({ plan }) => plan)].flatMap(other => other?.recipe?.id === plan.recipe.id ? [other.recipe.inputs] : []));
    if (strange) throw new ScheduleError(`The password in "${inputs.properties[strange].title ?? strange}" was entered for another automation. Enter it here again.`);
    try { validateInputs(...knownInputs(inputs, this.secrets.open(plan.recipe.inputs, passwords))); } catch (error) { throw new ScheduleError(error instanceof Error ? error.message : String(error)); }
    const effects = plan.recipe.effects as RecipeEffect, grant = plan.recipe.grant, person = callerIsPerson();
    // Kept turned off, it may wait for a grant; it is on only with one.
    if (needsGrant(effects) && !grant && plan.enabled) throw new ScheduleRefused(`${plan.recipe.id} can ${effects}. It is scheduled only with a person's grant for this schedule, in the console (Automations) or with waymark recipes schedule --grant ${effects}.`, 'NEEDS_GRANT', { effect: effects });
    if (grant && effectRank(grant.effect) < effectRank(effects)) throw new ScheduleError(`The grant covers "${grant.effect}", and ${plan.recipe.id} goes as far as "${effects}".`);
    const given = ({ seen: _seen, ...grant }: Partial<NonNullable<RecipePlan['recipe']['grant']>> = {}) => canonical(grant), changed = given(grant) !== given(before?.recipe?.grant);
    if (grant && !person && (changed || (plan.enabled && !before?.enabled))) throw new ScheduleError('Only a person grants a schedule more than draft, or turns such a schedule on. An agent can change the rest, turn it off, or remove the grant.');
    // It was given to what the person had looked at: neither another recipe nor another version of it goes on with that.
    if (grant && !person && !(before?.recipe?.id === plan.recipe.id && this.mounted.fits(manifest, before.recipe.version))) throw new ScheduleError(`Only a person lets ${plan.recipe.id} ${manifest.version} ${effects}: the grant of this schedule was given to ${before?.recipe?.id} ${before?.recipe?.version}. Nothing was changed.`);
  }

  private async runScheduled(plan: RecipeJob, visits: RunVisits, signal: AbortSignal, deadline: number, folder: () => string, trigger: RunTrigger): Promise<{ value: unknown; moduleHash: string; draft?: Draft }> {
    const { manifest, hash } = this.loaded(plan.recipe.id);
    if (!this.mounted.fits(manifest, plan.recipe.version)) throw new RunEnded(`The schedule is for ${plan.recipe.id} ${plan.recipe.version}, and ${manifest.version} is installed. Nothing ran; edit the schedule.`, { code: 'OTHER_VERSION', values: { recipe: plan.recipe.id, wanted: plan.recipe.version, there: manifest.version } });
    const once = this.once.get(plan.id), recipe = manifest.automation!.recipe!, { inputs: rules } = recipe, given = this.secrets.open(plan.recipe.inputs, secretInputs(rules)), { inputs, empty } = filledInputs(rules, given, plan, trigger);
    this.once.delete(plan.id);
    const option = takenForOptions(programsOf(manifest.automation!.recipe!), Object.fromEntries(Object.entries(inputs).filter(([name, value]) => value !== plan.recipe.inputs[name] && !secretInputs(rules).includes(name))));
    if (option) throw new ScheduleRefused(`"${option.word.slice(0, 80)}" came for ${rules.properties[option.input].title ?? option.input}, and it begins with a dash, so the script would take it for an option. Nothing ran. Give this input a flag of its own such as --text, or let the script read ${variableOf(option.input)} from its environment.`, 'LOOKS_LIKE_OPTION', { input: option.input });
    if (empty !== undefined) return { value: { summary: createTranslator(this.runtime.getConfig().uiLanguage).t('没有要处理的内容：“{0}”是空的。', [empty]), rows: [] }, moduleHash: hash };
    const { grant = once?.grant, filled } = plan.recipe, held = once ? undefined : await heldFor(plan, recipe, { given, filled: inputs, trigger, titled: this.titledIn(manifest) });
    // The draft that the person saw goes on as it is; only its passwords are not in the record.
    const work = once ? { resume: once.run, inputs: Object.fromEntries(secretInputs(rules).flatMap(name => name in inputs ? [[name, inputs[name]]] : [])) } : { inputs };
    const record = await this.runner.run({ manifest, hash, ...work, startedBy: trigger.startedBy, filled, held, before: trigger.before ?? (trigger.files && { files: trigger.files }), profile: plan.profile ?? DEFAULT_PROFILE, trigger: 'schedule', by: `schedule ${plan.name}`, schedule: plan.id, zone: plan.timezone,
      ...(held ? { grant: 'draft' as const } : grant ? { grant: grant.effect, grantedBy: grant.by } : {}), visits: this.paced(visits), attended: visits.manual, signal, deadline, folder, made: visits.made,
      ...((plan.limitMinutes ?? 0) > usualMinutes(manifest.automation!.recipe!) ? { extend: true } : {}), onChange: record => { this.atWork.set(plan.id, record.id); this.onChange?.(record); } }).finally(() => this.atWork.delete(plan.id));
    return { value: this.cameTo(record, recipe), moduleHash: hash, ...(record.status === 'gated' ? { draft: { run: record.id, ...(held ? { held } : {}) } } : {}) };
  }

  /** What a run came to, for the record of its schedule. Throws why, where it did not do its work. */
  private cameTo(record: RunOutcome, recipe: Recipe): unknown {
    const kept = () => this.kept(record, receiptOf(record, recipe));
    if (['succeeded', 'gated'].includes(record.status) || record.alreadyDone) return kept();
    const summary = this.halfRead(recipe, record);
    if (summary) return { ...kept(), summary, more: true };
    throw new RecipeFailure(`${record.status}: ${record.error?.message ?? record.next ?? ''}`.trim(), record.error?.reason ?? record.error?.code ?? record.status.toUpperCase(), record.id,
      whyOfRecipe(record.status, record.error, onlyPrograms(recipe)));
  }

  /**
   * What a scheduled reading that ended too early says (#333): why, how much is left, and that the next run begins with
   * it. Undefined where it read nothing at all; that is a failure, and no result.
   */
  private halfRead(recipe: Recipe, record: RunRecord): string | undefined {
    if (record.recipe.effects !== 'read' || collectStepOf(recipe) || !record.rows?.count && !Object.values(record.progress).some(read => read.length)) return undefined;
    const { t } = createTranslator(this.runtime.getConfig().uiLanguage), left = leftOf(recipe, record), broke = record.status === 'failed' && record.error?.reason !== 'PHASE_BUDGET';
    return [broke ? t('中途出错，没有读完。') : record.status === 'stopped' ? t('中途停下了，没有读完。') : t('时间到了，没有读完。'),
      left ? t('还剩 {0} 项，下次先读这些。', [left]) : '', broke ? t('原因：{0}', [record.error!.message]) : ''].filter(Boolean).join(' ');
  }

  /**
   * What the schedule keeps of a run (#328): the sentence and the tables where the recipe makes some, or else the rows it
   * read and how each site went. The receipt itself stays with the run, which `run` names.
   */
  private kept(record: RunOutcome, receipt: Receipt): Record<string, unknown> {
    const run = { recipeRun: record.id };
    // All a program left is its result, as that of a module is.
    if (record.programs && record.report) return { ...this.journal.report(record.id) as object, ...run };
    if (record.report) { const { summary, blocks } = this.journal.report(record.id) as { summary: string; blocks: unknown[] }, { found, hits } = record.report; return { summary, blocks, hits, ...(found ? { found } : {}), ...run }; }
    if (!record.rows) return { ...receipt };
    const missed = Object.entries(record.sites ?? {}).flatMap(([site, { missed }]) => missed.map(item => ({ site, item })));
    return { rows: this.journal.rows(record.id, Infinity), ...(missed.length ? { blocks: [{ type: 'table', title: 'not read', rows: missed }] } : {}), ...run };
  }

  /** Saves a saved script as a recipe in the person's own folder of recipes, and installs it. */
  fromScript(name: string, options: FromScriptOptions, by: RecipeActor): { recipe: RecipeSummary; dropped: string[] } {
    if (!by.person) throw new WaymarkError('ACTION_DENIED', 'A person saves a script as a recipe, in the console or with waymark recipes save-script.', { reason: 'PERSON_REQUIRED' });
    const file = join(this.runtime.audit.root, 'declarative-scripts.json');
    const scripts = JSON.parse(readFileSync(file, 'utf8')) as Record<string, DeclarativeScript>;
    const script = scripts[name];
    if (!script) throw new WaymarkError('USAGE', `There is no saved script "${name}".`, { reason: 'SCRIPT_UNKNOWN' });
    const { manifest, dropped } = recipeFromScript(script, options);
    const parsed = parseManifest(manifest, `recipe from script ${name}`, { own: true }), folder = join(this.root, 'local', parsed.id);
    mkdirSync(folder, { recursive: true });
    atomicWriteFileSync(join(folder, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
    this.install(parsed.id, by);
    return { recipe: this.list().find(item => item.id === parsed.id)!, dropped };
  }
}

function recipeIn<T extends { manifest: PackageManifest }>(found: T): T {
  const { id, kind, automation } = found.manifest;
  if (!isRecipeManifest(found.manifest)) throw new WaymarkError('USAGE', `${id} is a ${kind}${automation ? ` (${automation.format})` : ''}, not a recipe.`, { reason: 'NOT_A_RECIPE' });
  return found;
}

/** The site packs that know a way for what a collecting recipe reads. */
const readersOf = ({ purposes }: CollectStep, packs: SitePackRef[]): SitePackRef[] =>
  packs.filter(pack => purposes.some(purpose => pack.sitePack.purposes?.[purpose] && routesFor(pack, purpose, true).some(({ enabled }) => enabled)));

/** What a filled-in form of a collecting recipe asks for. A list may be typed as lines or given as a list. */
function askedOf(step: CollectStep): Pick<CollectAsk, 'step' | 'links' | 'sites' | 'words' | 'times' | 'percent' | 'heading' | 'when' | 'below' | 'pages' | 'boards' | 'posts' | 'topics'> {
  const listOf = (value: unknown) => (Array.isArray(value) ? value : String(value ?? '').split(/[\n\r]+/)).map(item => String(item).trim()).filter(Boolean);
  const words = listOf(step.words).flatMap(line => line.split(/[,，、;；]/)).map(word => word.trim()).filter(Boolean), number = (value: unknown) => { const found = Number(value); return value === undefined || value === '' || !Number.isFinite(found) ? undefined : found; };
  return { step, links: listOf(step.links), sites: listOf(step.sites), words, times: number(step.times), percent: number(step.percent), heading: step.heading?.trim() || undefined,
    when: step.when, below: number(step.below), pages: number(step.pages), boards: listOf(step.boards),
    posts: step.posts === true || step.posts === 'true', topics: number(step.topics) };
}

/** The choices of an input field of that name, at the top or in the rows of a list; one of them, or several. */
function choicesOf(properties: Record<string, unknown>, name: string): string[] {
  const fields = Object.entries(properties).flatMap(([key, field]) => {
    const items = (field as { items?: { properties?: Record<string, unknown> } }).items?.properties ?? {};
    return [...(key === name ? [field] : []), ...(items[name] ? [items[name]] : [])];
  });
  return fields.flatMap(field => { const { enum: one, items } = field as { enum?: string[]; items?: { enum?: string[] } }; return one ?? items?.enum ?? []; });
}

const instances = new WeakMap<BrowserRuntime, RecipeService>();
/** One recipe service for each browser runtime, beside the plaza (recipes/ next to plaza/). */
export function recipesOf(runtime: BrowserRuntime, challenges: ChallengeBroker): RecipeService {
  let service = instances.get(runtime);
  if (!service) {
    const plaza = plazaOf(runtime, challenges);
    instances.set(runtime, service = new RecipeService(runtime, plaza, join(dirname(plaza.registry.root), 'recipes'), challenges, pluginsOf(runtime, challenges).runtime.runner));
  }
  return service;
}

/** The recipe service of a runtime that has one already (the server makes it at its start), for callers without the broker. */
export function existingRecipes(runtime: BrowserRuntime): RecipeService | undefined { return instances.get(runtime); }

/** How an agent runs a recipe over MCP, with the tools that exist (no tool of its own). */
export const agentRunHint = (id: string, inputs: string[]) => ({ tool: 'schedules', action: 'run', plan: { recipe: { id, inputs: Object.fromEntries(inputs.map(name => [name, '…'])) }, profile: 'default' } });

export type { RunOutcome };
