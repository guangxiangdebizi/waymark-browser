import { canonical, collectStepOf, effectRank, fillDeep, fillTemplate, highestEffect, idempotencyKey, keepableInputs, needsGrant, onlyPrograms, secretInputs, UNGRANTED, validateInputs,
  type CollectStep, type InputValues, type ProgramStep, type Recipe, type RecipeCheck, type RecipeEffect, type RecipePhase, type TemplateScope } from '../../core/plaza/recipe.js';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import type { PackageManifest } from '../../core/plaza/manifest.js';
import type { SitePackRef } from '../../core/plaza/sitePack.js';
import { WaymarkError } from '../../errors.js';
import { combineSignals, throwIfUserAborted } from '../../core/abortRegistry.js';
import { callSignal, withCallSignal } from '../../core/callSignal.js';
import { after } from '../../core/deadline.js';
import type { RecipeDriver, RecipePage, RecipeVisits } from './driver.js';
import { newRecord, note, OWNER, RESUMABLE, standsAt, type RecipeJournal, type RunRecord } from './journal.js';
import { readList } from './lists.js';
import { beforeOf, keepProgram, TOLD, type RunProgram } from './program.js';
import { hasNetwork, offlineBy } from '../../schedules/failure.js';
import { inEnglish } from '../../schedules/health.js';
import { heldText } from '../../schedules/held.js';
import { hashOf, type RunContext } from '../../schedules/context.js';
import { cut } from '../../schedules/results.js';
import { keepIn } from '../../schedules/runFiles.js';
import type { Report } from '../collect/report.js';
import { checkOrigin, holds, probe, runSteps, stopped, timeLeft, type StepContext } from './steps.js';
import { turnsAfter } from './turns.js';

/**
 * The recipe runner (#94 phase 1). One run goes phase by phase; after each phase the journal holds a checkpoint, so a
 * rerun of the same work continues instead of starting again. The profile is held for the whole run. Before a phase that
 * cannot be undone, the checks read the page back and the intent is written down; after a crash the run looks before it
 * repeats such a phase, or stops and says that it may already have happened. A phase whose effect is above what the run
 * was granted is not started: by default a run ends at the draft.
 *
 * Taken from Temporal: a durable history that a rerun replays instead of redoing, and activities that must be
 * idempotent or checked. From GitHub Actions: named steps with their own time limit. From Playwright: expectations that
 * wait until they hold or time out, and locators tried in order. Left out: automatic retries of a step (a retried click
 * can publish twice; a rerun of the run is the retry, and it continues from the checkpoint), and parallel phases.
 */

export interface RunRequest {
  manifest: PackageManifest;
  hash: string;
  inputs: InputValues;
  profile: string;
  /** The highest effect a person allowed for this run. Left out: draft, or what an earlier part of this run had. */
  grant?: RecipeEffect;
  grantedBy?: string;
  trigger: RunRecord['trigger'];
  by: string;
  schedule?: string;
  /** Of that schedule: who set this run off, who had changed what it does, and why it may not go beyond the draft although it was granted more (schedules/held.ts). */
  startedBy?: RunRecord['startedBy'];
  filled?: RunRecord['filled'];
  held?: RunRecord['held'];
  /** Of that schedule. A run by hand has that of the computer. */
  zone?: string;
  /** Do the work once more although it was done. */
  again?: boolean;
  /** Continue this run rather than the latest of the same work. */
  resume?: string;
  /** After "may already have happened": what a person saw on the site. */
  looked?: { phase: string; happened: boolean };
  visits?: RecipeVisits;
  signal?: AbortSignal;
  /** When the run's own time is over (`limitMinutes` of a run or a schedule): it stops there, and the next run continues. */
  deadline?: number;
  /** Somebody gave the run that time on purpose, more than its phases have: a phase may use what the ones after it leave over. */
  extend?: boolean;
  /** Somebody has started it and waits for it, so a page that asks for a person has one. Nobody is there for the clock. */
  attended?: boolean;
  /** What came of the run that set this one off, for its first program. */
  before?: unknown;
  /** Where its programs leave files: the run of a schedule has a folder of its own. Left out: beside the record. */
  folder?: () => string;
  /** Where the schedule notes what its run is made with. */
  made?: RunContext;
  /** Called after every write of the journal, so that a page can show the phase. */
  onChange?: (record: RunRecord) => void;
}

export interface RunOutcome extends RunRecord { alreadyDone?: boolean }

const recipeOf = (manifest: PackageManifest): Recipe => {
  const recipe = manifest.automation?.recipe;
  if (!recipe) throw new WaymarkError('USAGE', `${manifest.id} is not a recipe. Nothing ran.`, { reason: 'NOT_A_RECIPE' });
  return recipe;
};

/**
 * When a phase is over: after its own budget, or, where somebody gave the run more time on purpose, as late as that leaves
 * the phases after it theirs. A list of a thousand entries then takes the hours its schedule has, not the time the
 * recipe's author thought of (#220). `given`: it is that time that ends the phase, so the next run goes on with it.
 */
function phaseEnd(phase: RecipePhase, later: RecipePhase[], { deadline = Infinity, extend = false }: Pick<RunRequest, 'deadline' | 'extend'>): { deadline: number; given: boolean } {
  const own = Date.now() + phase.budgetMs, room = extend ? deadline - later.reduce((sum, { budgetMs }) => sum + budgetMs, 0) : own;
  return { deadline: Math.min(deadline, Math.max(own, room)), given: room > own || deadline <= own };
}

/** Fields of a form that say something. */
const saying = (values: InputValues): InputValues => Object.fromEntries(Object.entries(values).filter(([, value]) => !(value === undefined || value === '' || value === false || Array.isArray(value) && !value.length)));

/**
 * What a run is made with, as far as that is known before its first phase. The hash is of what a recipe does: other words
 * for it make no other method. Of the inputs only what somebody filled in counts, so that a new version with one more
 * field that is left as it is asks the same as before; a secret does not count at all.
 */
function madeOf({ manifest, profile }: Pick<RunRequest, 'manifest' | 'profile'>, recipe: Recipe, inputs: InputValues): RunContext {
  const { phases, checks, origins, inputs: form } = recipe, { id, version, automation } = manifest;
  const defaults = saying(Object.fromEntries(Object.entries(form.properties).map(([name, field]) => [name, (field as { default?: unknown }).default])));
  const filledIn = Object.entries(saying(keepableInputs(form, inputs))).filter(([name, value]) => canonical(value) !== canonical(defaults[name]));
  return { waymark: runtimeBuildInfo().version, recipe: { id, version, hash: hashOf({ phases, checks, origins, pack: automation?.pack, defaults }) }, ...(pageless(recipe) ? {} : { profile }), inputs: hashOf(Object.fromEntries(filledIn)) };
}

/** A run that was stopped waits for no site any more. Its owner gives up the place in line when the run is over (schedules/visits.ts). */
function untilStopped(visits: RecipeVisits, signal: AbortSignal): RecipeVisits {
  return {
    async enter(url, profile, pauseMs) {
      let stop = () => {};
      const stopped = new Promise<never>((_, reject) => {
        stop = () => { try { throwIfUserAborted(signal); } catch (error) { reject(error); } };
        if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
      });
      try { await Promise.race([visits.enter(url, profile, pauseMs), stopped]); } finally { signal.removeEventListener('abort', stop); }
    },
    refused: (url, profile, reason) => visits.refused(url, profile, reason),
    done: profile => visits.done(profile)
  };
}

/** So long a run that was stopped waits for what it had asked the browser. */
const GIVEN_UP_MS = 15_000;

/**
 * The work of a run, and its end when that does not come: a call to the browser that never returns would otherwise keep
 * the run at work for ever, and every later one of the same work would be refused. Nothing more is done for it then,
 * because each step asks first whether the run was stopped.
 */
async function untilGivenUp(work: Promise<void>, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined, stop = () => {};
  const over = new Promise<never>((_, reject) => { stop = () => { timer = setTimeout(() => reject(stopped()), GIVEN_UP_MS); }; });
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  try { await Promise.race([work, over]); } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
}

/** A script may tell of a thousand steps in a second, and each write of the journal holds up all that Waymark does. */
const PROGRESS_MS = 500;

/** What a collecting recipe hands on to whoever reads for it (collect/service.ts): its step filled in, and the run. */
export type RunCollect = (step: CollectStep, inputs: InputValues, run: { record: RunRecord; request: RunRequest; visits?: RecipeVisits; deadline: number; signal: AbortSignal; onProgress: (done: number, total: number, now: string) => void }) => Promise<Report>;

/** A recipe that collects reads in profiles of its own, and one of programs opens no page at all: the profile of the run is neither opened nor held. */
const pageless = (recipe: Recipe): boolean => Boolean(collectStepOf(recipe)) || onlyPrograms(recipe);
const NO_PAGE = new Proxy({} as RecipePage, { get: () => () => { throw new WaymarkError('USAGE', 'This recipe has no page of its own.', { reason: 'NO_PAGE' }); } });

export class RecipeRunner {
  private readonly active = new Map<string, AbortController>();
  private beginning: Promise<unknown> = Promise.resolve();

  constructor(readonly journal: RecipeJournal, private readonly driver: RecipeDriver, private readonly packs: (id: string) => SitePackRef | undefined,
    private readonly audit?: { record(event: { action: string; status: string; detail?: unknown }): unknown }, private readonly collect?: RunCollect, private readonly program?: RunProgram) {}

  isRunning(id: string): boolean { return this.active.has(id); }

  /** Ends a run now. What it did before stays done; running it again continues from the phase it was in. */
  stop(id: string): boolean {
    const controller = this.active.get(id);
    controller?.abort(stopped());
    return Boolean(controller);
  }

  /** Nobody wants what waits at its draft. Its tab is closed. Like any other run that was stopped, it can be gone on with later. */
  async decline(id: string): Promise<RunRecord | undefined> {
    return await this.inTurn(async () => {
      const record = this.active.has(id) ? undefined : this.journal.asItIs(id);
      if (record?.status !== 'gated') return undefined;
      await this.driver.close?.(id, false).catch(() => undefined);
      waitNoLonger(record, 'given up at its draft');
      this.audit?.record({ action: 'recipe.stop', status: 'success', detail: { id, recipe: record.recipe.id, phase: record.phase, ...(record.schedule ? { schedule: record.schedule } : {}) } });
      return this.journal.save(record);
    });
  }

  async run(request: RunRequest): Promise<RunOutcome> {
    const recipe = recipeOf(request.manifest), secrets = secretInputs(recipe.inputs);
    const controller = new AbortController();
    // Looking for a run of the same work and putting this one down is one step: two at once would both do what is done only once.
    const begun = await this.inTurn(async () => {
      const found = await this.begin(request, recipe, secrets);
      if ('record' in found) this.active.set(found.record.id, controller);
      return found;
    });
    if ('done' in begun) return begun.done;
    const { record, inputs } = begun;
    if (request.signal?.aborted) controller.abort(stopped()); else request.signal?.addEventListener('abort', () => controller.abort(stopped()), { once: true });
    const release = pageless(recipe) ? () => undefined : this.driver.hold(request.profile, record.id);
    try {
      // A stop reaches what the browser is doing for the run, and not only its next step.
      await untilGivenUp(withCallSignal(combineSignals(callSignal(), controller.signal), () => this.phases(request, recipe, record, inputs, controller.signal, secrets)), controller.signal);
    } catch (error) {
      await this.failed(record, error, { aborted: controller.signal.aborted, over: request.deadline !== undefined && Date.now() >= request.deadline - 50, page: !pageless(recipe), program: onlyPrograms(recipe) });
    } finally {
      await this.leave(record, highestEffect(recipe) !== 'read' && record.status !== 'succeeded', Boolean(request.attended));
      release();
      this.active.delete(record.id);
      record.endedAt = new Date().toISOString();
      this.save(record, request);
      await this.journal.prune().catch((error: unknown) => { console.warn(`[waymark] old recipe runs could not be removed: ${error instanceof Error ? error.message : String(error)}`); });
      this.audit?.record({ action: 'recipe.run', status: record.status === 'succeeded' || record.status === 'gated' ? 'success' : 'failure', detail: { id: record.id, recipe: record.recipe.id, version: record.recipe.version, status: record.status, phase: record.phase,
        ...(record.schedule ? { schedule: record.schedule } : {}), ...(record.grantedBy ? { grantedBy: record.grantedBy } : {}), ...(record.startedBy ? { startedBy: record.startedBy } : {}), ...(record.filled ? { filledBy: record.filled } : {}), ...(record.held && record.status === 'gated' ? { held: true } : {}) } });
    }
    return record;
  }

  /**
   * The run is over with its tab. Where it stopped short of its work, a person looks at the page or goes on with it
   * (`acts`). Of a run that only reads nothing is left to do there, unless the site asks for a person, and there is one.
   */
  private async leave(record: RunRecord, acts: boolean, attended: boolean): Promise<void> {
    const { stands } = record, asks = attended && stands !== undefined, page = await this.driver.close?.(record.id, acts || asks).catch(() => undefined);
    record.stands = asks && page !== undefined ? { origin: stands.origin, page } : undefined;
  }

  /** Whoever starts the same work once more has given up on the pages where earlier runs of it stand. */
  private async giveUp(runs: RunRecord[]): Promise<void> {
    for (const run of runs) if (run.stands?.page !== undefined) {
      await this.driver.close?.(run.id, false).catch(() => undefined);
      this.journal.save({ ...run, stands: undefined });
    }
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.beginning.then(work);
    this.beginning = run.catch(() => undefined);
    return run;
  }

  /** Finds the run to continue, or makes a new one; or answers that this work was done already. */
  private async begin(request: RunRequest, recipe: Recipe, secrets: string[]): Promise<{ record: RunRecord; inputs: InputValues } | { done: RunOutcome }> {
    const { manifest } = request;
    let previous = request.resume ? this.journal.get(request.resume) : undefined;
    // Secrets are not kept: a run that continues is given them again.
    const given = previous ? { ...Object.fromEntries(Object.entries(previous.inputs).filter(([key]) => !secrets.includes(key))), ...request.inputs } : request.inputs;
    const inputs = validateInputs(recipe.inputs, given);
    const key = idempotencyKey(manifest, request.profile, inputs, secrets), collects = Boolean(collectStepOf(recipe));
    // A reading belongs to its day, so a schedule that only reads begins anew each time (#333), and a collecting run always does.
    const daily = !collects && !request.resume && request.trigger === 'schedule' && highestEffect(recipe) === 'read';
    // Somebody who starts a program once more wants it to run, and not to hear how the last time went; only `resume` goes on with a phase.
    const anew = collects || daily || !request.resume && onlyPrograms(recipe);
    // Its turns go on from the last run of its schedule, whatever the list or the recipe's version was then, or from that of another schedule for the same work.
    const past = daily ? await this.journal.list({ recipe: manifest.id }) : [], last = past.find(run => request.schedule && run.schedule === request.schedule || run.trigger === 'schedule' && run.key === key);
    const found = previous ? undefined : daily ? past.find(run => run.key === key) : await this.journal.latest(key);
    // As it is now: it may have ended while all the others were read, and what is done must not be gone on with.
    if (found) previous = this.journal.asItIs(found.id);
    if (previous && this.active.has(previous.id)) throw new WaymarkError('CONFLICT', `This work is running already (run ${previous.id}). Stop it first, or wait for it.`, { reason: 'RUN_ACTIVE', run: previous.id });
    // A program that waited at its draft had not begun. This is its run now, and nobody may let it do the same a second time from there.
    if (anew && previous?.status === 'gated') { waitNoLonger(previous, `started anew by ${request.by}`); this.journal.save(previous); }
    const irreversible = recipe.phases.some(phase => phase.irreversible);
    if (previous?.status === 'succeeded' && irreversible && !request.again && !request.resume) {
      return { done: { ...previous, alreadyDone: true, next: `This work was done on ${previous.endedAt ?? previous.startedAt} (run ${previous.id}); nothing was repeated. Ask for it again on purpose to do it once more.` } };
    }
    // A record `running` that no run here holds was left by a run that ended without saying so.
    const continues = previous && !anew && (RESUMABLE.has(previous.status) || previous.status === 'running');
    if (request.resume && !continues && !anew) throw new WaymarkError('USAGE', `Run ${request.resume} is ${previous?.status}, so there is nothing to continue.`, { reason: 'RUN_NOT_RESUMABLE' });
    const grant = request.grant ?? (continues ? previous!.grant : UNGRANTED);
    const whose = { grantedBy: continues && request.grant === undefined ? previous!.grantedBy : undefined, startedBy: request.startedBy, filled: request.filled, held: request.held };
    const record = continues ? Object.assign(previous!, { ...whose, status: 'running' as const, owner: OWNER, grant, endedAt: undefined, error: undefined, next: undefined, stands: undefined, trigger: request.trigger, by: request.by })
      : newRecord({ key, recipe: { id: manifest.id, version: manifest.version, hash: request.hash, effects: highestEffect(recipe), ...(manifest.name ? { name: manifest.name } : {}) }, profile: request.profile,
        inputs: keepableInputs(recipe.inputs, inputs), grant, trigger: request.trigger, by: request.by, ...(request.schedule ? { schedule: request.schedule } : {}), ...whose, before: turnsAfter(last) });
    // The same object for both: whatever is learned while it runs is known of a run that ends early too.
    record.context = Object.assign(request.made ?? {}, madeOf(request, recipe, inputs));
    if (request.grant && needsGrant(request.grant)) { record.grantedBy = request.grantedBy ?? request.by; note(record, `${record.grantedBy} allowed "${request.grant}" for this run`); }
    if (request.looked) this.applyLook(record, request.looked);
    note(record, continues ? `continued by ${request.by}` : `started by ${request.by}`);
    // The clock leaves such a page to whoever is at it.
    if (request.attended) await this.giveUp(daily ? past.filter(run => run.key === key || request.schedule !== undefined && run.schedule === request.schedule) : previous && !continues ? [previous] : []);
    return { record: this.save(record, request), inputs };
  }

  /** A person looked at the site after "may already have happened". */
  private applyLook(record: RunRecord, looked: NonNullable<RunRequest['looked']>): void {
    const intent = record.intents[looked.phase];
    if (!intent || intent.state !== 'intended') throw new WaymarkError('USAGE', `Phase "${looked.phase}" of run ${record.id} has nothing to look at.`, { reason: 'NOTHING_TO_LOOK_AT' });
    intent.looked = { at: new Date().toISOString(), seen: looked.happened };
    if (looked.happened) { intent.state = 'seen'; record.phases[looked.phase] = { status: 'done', endedAt: intent.looked.at, note: 'a person saw it had happened' }; }
    note(record, `a person looked: "${looked.phase}" ${looked.happened ? 'had happened' : 'had not happened'}`);
  }

  private save(record: RunRecord, request: Pick<RunRequest, 'onChange'>): RunRecord {
    this.journal.save(record);
    try { request.onChange?.(record); } catch { /* a listener never decides the run */ }
    return record;
  }

  /** Writes down how far a run is: at once, and from then on the newest every half second. What comes last is written with the end of its phase. */
  private progress(record: RunRecord, request: RunRequest): { tell(counted: NonNullable<RunRecord['counted']>): void; end(): void } {
    let timer: ReturnType<typeof setTimeout> | undefined, fresh = false;
    const write = () => { fresh = false; this.save(record, request); timer = setTimeout(() => { timer = undefined; if (fresh) write(); }, PROGRESS_MS); };
    return { tell: counted => { record.counted = counted; if (timer) fresh = true; else write(); }, end: () => clearTimeout(timer) };
  }

  private context(request: RunRequest, recipe: Recipe, record: RunRecord, page: RecipePage, scope: TemplateScope, signal: AbortSignal): StepContext {
    const packOf = (id: string) => { const found = this.packs(id); if (found) record.context!.packs = { ...record.context!.packs, [found.id]: found.version }; return found; };
    const pack = request.manifest.automation?.pack ? packOf(request.manifest.automation.pack) : undefined;
    if (request.manifest.automation?.pack && !pack) throw new WaymarkError('USAGE', `The recipe uses the site pack ${request.manifest.automation.pack}, which is neither built in nor installed. Nothing ran.`, { reason: 'PACK_NOT_INSTALLED', pack: request.manifest.automation.pack });
    // Left out, the allowlist is the sites of the packs the recipe uses; a list adds the pack it reads (lists.ts).
    const origins = recipe.origins ?? [...(pack?.sitePack.origins ?? [])];
    return { record, page, profile: request.profile, recipe, pack, packOf, origins, scope, deadline: 0, phase: '', signal, visits: request.visits && untilStopped(request.visits, signal),
      checkpoint: () => this.save(record, request), readList, collect: (step, ctx) => this.collected(step, ctx, record, request), program: (step, ctx) => this.programmed(step, ctx, record, request),
      onRows: rows => { record.rows = { count: (record.rows?.count ?? 0) + rows.length, file: this.journal.appendRows(record.id, rows) }; } };
  }

  private async phases(request: RunRequest, recipe: Recipe, record: RunRecord, inputs: InputValues, signal: AbortSignal, secrets: string[]): Promise<void> {
    const scope: TemplateScope = { inputs, vars: { ...record.vars } };
    const page = pageless(recipe) ? NO_PAGE : await this.driver.open(request.profile, record.id);
    const ctx = this.context(request, recipe, record, page, scope, signal);
    // A note about the run never decides the run.
    if (page !== NO_PAGE) try { Object.assign(record.context!, this.driver.madeWith?.(request.profile, ctx.origins)); } catch { /* not known, then */ }
    const guard = recipe.phases.find(phase => needsGrant(phase.effect))?.name;
    for (const [index, phase] of recipe.phases.entries()) {
      if (record.phases[phase.name]?.status === 'done') continue;
      Object.assign(ctx, { phase: phase.name, ...phaseEnd(phase, recipe.phases.slice(index + 1), request) });
      record.phase = phase.name;
      // A crash during this phase: look first, before anything opens the phase's page or acts.
      if (phase.irreversible && record.intents[phase.name]?.state === 'intended' && !await this.mayStart(phase, ctx, record, request)) continue;
      if (phase.prepare) await runSteps(phase.prepare, ctx, 'p');
      const checks = recipe.checks.filter(check => (check.before ?? guard) === phase.name);
      if (checks.length && !await this.check(checks, ctx, record, request)) return;
      if (needsGrant(phase.effect) && effectRank(phase.effect) > effectRank(record.grant)) return this.gate(record, phase, request);
      await this.phase(phase, ctx, record, request, secrets);
    }
    record.status = 'succeeded';
    record.phase = undefined;
    record.next = undefined;
  }

  /** The step of a recipe that reads in profiles of its own. The record keeps the beginning of what was found, and the file beside it the whole. */
  private async collected(step: CollectStep, ctx: StepContext, record: RunRecord, request: RunRequest): Promise<void> {
    if (!this.collect) throw new WaymarkError('UNSUPPORTED', 'This Waymark cannot collect. Nothing was opened.', { reason: 'NO_COLLECTOR' });
    const filled = fillDeep(step, ctx.scope), progress = this.progress(record, request);
    const report = await this.collect(filled, ctx.scope.inputs, { record, request, visits: ctx.visits, deadline: ctx.deadline, signal: ctx.signal, onProgress: (done, total, now) => progress.tell({ done, total, now }) }).finally(progress.end);
    this.journal.writeReport(record.id, report);
    record.report = { summary: cut(report.summary, 500), hits: report.hits.length, ...(report.comparedWith ? { comparedWith: report.comparedWith } : {}), ...(String(filled.tell) === 'true' && report.hits.length ? { found: report.hits.slice(0, TOLD) } : {}) };
    record.rows = { count: report.counts.rows, file: 'report.json' };
    if (record.counted) record.counted = { done: report.counts.read, total: report.counts.asked };
    // Whoever relies on it has to hear that nothing came. The table says why, page by page.
    if (report.counts.read) return;
    if (!report.counts.asked) throw new WaymarkError('NAVIGATION_FAILED', 'There is nothing to read: no link or site is filled in.', { reason: 'NOTHING_ASKED' });
    // Only the translated reason from the missed-pages table. Its detail, URL and title stay in the receipt.
    const why = report.blocks.find(table => table.columns?.some(column => column.key === 'why'))?.rows[0]?.why;
    const first = typeof why === 'string' && why ? ` First reason: ${cut(why, 200)}.` : '';
    throw new WaymarkError('NAVIGATION_FAILED', `None of the pages could be read.${first} The receipt says why, page by page.`, { reason: hasNetwork() ? 'NOTHING_READ' : 'OFFLINE', ...(first ? { about: { first: cut(why as string, 200) } } : {}) });
  }

  /** The step that runs a program. It ends with the phase's budget at the latest, and what it left by then is kept. */
  private async programmed(step: ProgramStep, ctx: StepContext, record: RunRecord, request: RunRequest): Promise<void> {
    if (!this.program) throw new WaymarkError('UNSUPPORTED', 'This Waymark runs no programs. Nothing was started.', { reason: 'NO_PROGRAMS' });
    const folder = request.folder?.() ?? this.journal.filesOf(record).folder(), progress = this.progress(record, request), over = new AbortController(), callOff = () => over.abort();
    if (request.folder) record.folder = folder;
    const inTime = after(ctx.deadline - Date.now(), callOff);
    ctx.signal.addEventListener('abort', callOff, { once: true });
    if (ctx.signal.aborted) callOff();
    try {
      const end = await this.program(step, { record, inputs: ctx.scope.inputs, secret: secretInputs(ctx.recipe.inputs), before: beforeOf(this.journal, record, ctx.scope.vars, request.before), folder: this.journal.folderOf(record.id), files: folder, signal: over.signal, deadline: ctx.deadline, onProgress: progress.tell });
      const wrong = await keepProgram(this.journal, record, ctx.phase, end, path => keepIn(folder, path));
      // Ended by us, it has no fault to tell of: whoever stopped it, or the time, is the reason.
      if (over.signal.aborted) timeLeft(ctx);
      if (wrong) throw wrong;
    } finally {
      progress.end();
      inTime();
      ctx.signal.removeEventListener('abort', callOff);
    }
  }

  /** Runs one phase within its budget; the journal holds its start, and its end as the checkpoint. */
  private async phase(phase: RecipePhase, ctx: StepContext, record: RunRecord, request: RunRequest, secrets: string[]): Promise<void> {
    const started = Date.now();
    record.phases[phase.name] = { status: 'running', startedAt: new Date(started).toISOString() };
    if (phase.irreversible) record.intents[phase.name] = { at: new Date().toISOString(), state: 'intended' };
    // On disk before the first step: after a crash from here on, the rerun knows this phase may have taken effect.
    this.save(record, request);
    await runSteps(phase.steps, ctx);
    const secretValues = new Set(secrets.map(name => String(ctx.scope.inputs[name])));
    record.vars = Object.fromEntries(Object.entries(ctx.scope.vars).map(([key, value]) => [key, typeof value === 'string' && secretValues.has(value) ? '[secret]' : value]).filter(([, value]) => !Array.isArray(value)));
    record.phases[phase.name] = { status: 'done', startedAt: record.phases[phase.name].startedAt, endedAt: new Date().toISOString(), ms: Date.now() - started };
    if (phase.irreversible) record.intents[phase.name].state = 'done';
    if (ctx.recipe.receipt.screenshots === 'phases') await this.shot(ctx, record, `phase-${phase.name}`);
    note(record, `phase ${phase.name} done in ${Math.round((Date.now() - started) / 100) / 10} s`);
    this.save(record, request);
  }

  /** After a crash during an irreversible phase: look before repeating it, or stop and say so. False: it had happened. */
  private async mayStart(phase: RecipePhase, ctx: StepContext, record: RunRecord, request: RunRequest): Promise<boolean> {
    const intent = record.intents[phase.name];
    if (intent.looked?.seen === false) return true;
    if (!phase.alreadyDone) {
      record.status = 'needs_look';
      record.next = `Phase "${phase.title ?? phase.name}" may already have happened before the run stopped on ${intent.at}. Look at the site first. Then continue the run and say whether it happened; it is not repeated blindly.`;
      throw new LookFirst(record.next);
    }
    const look = phase.alreadyDone;
    if (look.open) {
      const url = String(fillTemplate(look.open, ctx.scope));
      checkOrigin(url, ctx);
      await ctx.page.navigate(url, Math.min(look.timeoutMs ?? 30_000, phase.budgetMs));
    }
    const until = Date.now() + (look.timeoutMs ?? 5000);
    let seen = await holds(look.when, ctx);
    // Stopped, or out of time before the look was over: that is no answer, so it must not end as "it had not happened".
    while (!seen && Date.now() < until) { timeLeft(ctx); await new Promise(resolve => setTimeout(resolve, 250)); seen = await holds(look.when, ctx); }
    intent.looked = { at: new Date().toISOString(), seen };
    note(record, `looked whether "${phase.name}" had happened: ${seen ? 'it had, so it was not repeated' : 'it had not, so it runs now'}`);
    if (!seen) return true;
    intent.state = 'seen';
    record.phases[phase.name] = { status: 'done', endedAt: intent.looked.at, note: 'it had happened before the run stopped' };
    this.save(record, request);
    return false;
  }

  /** Reads the page back. A difference stops the run before the phase, with the field, what was expected and what is there. */
  private async check(checks: RecipeCheck[], ctx: StepContext, record: RunRecord, request: RunRequest): Promise<boolean> {
    record.checks = record.checks.filter(item => !checks.some(check => check.field === item.field));
    for (const check of checks) {
      const state = await probe(check.target, ctx), expected = typeof check.expect === 'string' ? fillTemplate(check.expect, ctx.scope) : check.expect;
      const actual = !state.found ? null : check.property === 'checked' ? Boolean(state.checked) : check.property === 'text' ? state.text ?? state.value ?? '' : state.value ?? state.text ?? '';
      const norm = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value;
      const ok = actual !== null && (check.match === 'contains' ? String(norm(actual)).includes(String(norm(expected))) : String(norm(actual)) === String(norm(expected)));
      record.checks.push({ field: check.field, phase: ctx.phase, expected, actual, ok, ...(ok ? {} : { screenshot: await this.shot(ctx, record, `check-${check.field}`) }) });
    }
    const failed = record.checks.filter(item => !item.ok && checks.some(check => check.field === item.field));
    if (!failed.length) { this.save(record, request); return true; }
    record.status = 'check_failed';
    record.error = { message: `The page does not show what this run entered: ${failed.map(item => `${item.field} is ${JSON.stringify(item.actual)}, expected ${JSON.stringify(item.expected)}`).join('; ')}. Phase "${ctx.phase}" was not started.`, code: 'CONFLICT', reason: 'CHECK_FAILED' };
    record.next = 'Correct the field on the page, or change the inputs, then run it again; it continues from here.';
    return false;
  }

  private gate(record: RunRecord, phase: RecipePhase, request: RunRequest): void {
    record.status = 'gated';
    record.phases[phase.name] = { status: 'gated', note: `needs a grant of "${phase.effect}"` };
    record.next = `${record.held ? `${heldText(record.held, inEnglish())} ` : ''}Stopped before "${phase.title ?? phase.name}": it would ${phase.effect}, and this run was allowed to go as far as "${record.grant}". A person can allow "${phase.effect}" for this run and continue it; nothing before is repeated.`;
    note(record, `stopped at the gate before ${phase.name}`);
    this.save(record, request);
  }

  private async shot(ctx: StepContext, record: RunRecord, name: string): Promise<string | undefined> {
    try {
      const png = await ctx.page.screenshot();
      if (!png) return undefined;
      const file = this.journal.screenshot(record.id, name, png);
      record.screenshots.push(file);
      return file;
    } catch { return undefined; }
  }

  private async failed(record: RunRecord, error: unknown, { aborted, over, page: opened, program }: { aborted: boolean; over: boolean; page: boolean; program: boolean }): Promise<void> {
    if (error instanceof LookFirst) return;
    const known = error instanceof WaymarkError ? error : undefined, budget = known?.data.reason === 'PHASE_BUDGET';
    // A step that gets only the rest of the time fails in its own words when that is over: it is the time all the same.
    if (over || budget && known.data.given) {
      record.status = 'interrupted';
      record.next = program ? 'Its time was over, so the program was ended before it was done. Give it more minutes, or let it do its work in parts and say `more` in its result.'
        : record.trigger === 'schedule' && record.recipe.effects === 'read' ? 'The time was over before everything was read. The next run of the schedule begins with what is left.'
        : 'The run\'s time was over before its work was. The next run continues with what is left; nothing done is repeated.';
      note(record, `the time of the run was over${budget || aborted ? '' : `; its last step ended with: ${error instanceof Error ? error.message : String(error)}`}`);
      return;
    }
    record.status = aborted || known?.code === 'USER_ABORTED' ? 'stopped' : 'failed';
    // The pacer says in its own errors that the site is to be left alone (schedules/visits.ts), which is not the fault of the schedule.
    const paced = (error as { code?: unknown } | undefined)?.code;
    record.error = { message: error instanceof Error ? error.message : String(error), ...(known ? { code: known.code, reason: offlineBy(error) ? 'OFFLINE' : String(known.data.reason ?? '') || undefined, ...(typeof known.data.field === 'string' ? { field: known.data.field } : {}), ...(known.data.about && typeof known.data.about === 'object' ? { about: known.data.about as Record<string, string | number> } : {}) } : typeof paced === 'string' ? { code: paced } : {}) };
    // The risk check knows such a page too, and after a click only that looks (src/ecosystem/runner.ts).
    if (known?.data.reason === 'RISK_TRIPPED') record.stands = standsAt(String(known.data.url));
    if (record.phase && record.phases[record.phase]?.status === 'running') record.phases[record.phase].status = record.status === 'stopped' ? 'stopped' : 'failed';
    record.next ??= typeof known?.data.next === 'string' ? known.data.next : record.phase ? `Run it again to continue with phase "${record.phase}"; the phases before it are not repeated.` : undefined;
    // Never re-open a failed document or ask a renderer that already timed out for a screenshot.
    if (record.status === 'failed' && opened && !known?.data.noAnswer && !budget) {
      try { const page = await this.driver.open(record.profile, record.id); const png = await page.screenshot(); if (png) record.screenshots.push(this.journal.screenshot(record.id, `failed-${record.phase ?? 'start'}`, png)); } catch { /* no page */ }
    }
  }
}

/** A run that stood at its draft stands there no more. Whoever goes on with it later comes back to the same place, as with any run that was stopped. */
function waitNoLonger(record: RunRecord, why: string): void {
  Object.assign(record, { status: 'stopped', stands: undefined, next: `It was ${why}. Continue it to come back to the same place.` });
  if (record.phase) record.phases[record.phase] = { status: 'stopped' };
  note(record, why);
}

/** Not an error of the run: it stopped on purpose until a person has looked. */
class LookFirst extends Error {}
