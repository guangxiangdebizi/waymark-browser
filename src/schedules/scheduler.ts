import { createHash } from 'node:crypto';
import { currentActor, SYSTEM_ACTOR, type Actor } from '../audit/Actor.js';
import { SLOTS_BUSY } from '../browser/engine/slotsBusy.js';
import { withoutAccess } from '../core/auth/access.js';
import { collectSettings } from '../core/collectOptions.js';
import { after } from '../core/deadline.js';
import { MODULES_AT_ONCE } from '../core/modulesAtOnce.js';
import { PAGES_AT_ONCE } from '../core/scheduleOptions.js';
import { WaymarkError } from '../errors.js';
import { changes, compare, measure, type Analyze, type Insights } from './analysis.js';
import { onceFree, passes } from './busy.js';
import { BELIEVED_MS } from './clockBack.js';
import { SitePacer, type Pace } from './pacing.js';
import { afterwards, moduleFailure, type RunModule } from './module.js';
import { excerptOf, keepResult } from './results.js';
import type { RunContext } from './context.js';
import { ModuleLane, type ModuleRules } from './moduleLane.js';
import { isItems, isModule, isPage, isRecipe, minutesOf, PAGE_MINUTES, RunEnded, ScheduleError, SitePushback, type Capture, type ItemsJob, type Job, type ModuleJob, type PageJob, type Plan } from './plan.js';
import { PageFailed } from './failure.js';
import { visitRound } from './rounds.js';
import type { Place } from './ledger.js';
import { recipeBusy, recipePlaces } from './recipePlans.js';
import { CLOCK, isBySchedule, starterOf, type Starter } from './starter.js';
import { assertPlanAccess, profileOf, series, type Claim, type ScheduleStore } from './store.js';
import { triggerOf } from './trigger.js';
import { restingPages, RunVisits, SitePaced } from './visits.js';
import { whyOf, type Why } from './why.js';
import { holdOf } from './due.js';
import { FolderWatch } from './folderWatch.js';
import { draftText } from './held.js';
import { inEnglish } from './health.js';
import { WatchedFolders } from './watched.js';

const DEADLINE = PAGE_MINUTES * 60_000;
/** After an abort, how long a capture may take to close its tab before the worker slot is released anyway (at most the run's own deadline). */
const CLEANUP_GRACE = 10_000;
/** The schedules are looked at every 15 seconds. Between two looks further apart than this nobody watched the clock: Waymark was paused, or the computer slept. */
const LOOK_MS = 15_000, UNWATCHED_MS = 60_000;
/** For so long after such a gap runs wait for the network, which is looked for every few seconds. Some need none, so they do not wait for ever; a Waymark that was started for one run waits less. */
const WAKING_MS = 90_000, WAKING_ONE_MS = 30_000, WAKING_LOOK_MS = 3000;
/** Why a run was ended by hand, on its signal and in its record. */
const STOPPED = 'Stopped by hand.';
const ENDED: Why = { code: 'WAYMARK_ENDED' }, LATE: Why = { code: 'TIME_OVER' };
const timeBoxOver = (ms: number) => `The time box of ${Math.round(ms / 6000) / 10} minutes was over before the run was.`;

/**
 * Whose places a run takes. Workflow modules have their own (moduleLane.ts), and so have the strategies (#330): they read
 * with visitors, for longer than a page takes, and must not keep an account's pages and recipes from their times. Programs
 * may work for hours and open no page at all.
 */
type Places = 'modules' | 'visitors' | 'programs' | 'pages';
type Result = Parameters<ScheduleStore['complete']>[2];
/** What a module or a recipe came to, for whoever reads no more of it. */
const sentenceOf = ({ summary, rows, result }: Awaited<ReturnType<typeof keepResult>>): string => summary ?? (rows !== undefined ? `${rows} rows` : result === undefined ? 'The module returned nothing.' : 'The module finished.');
const placesFor = (plan: Plan): Places => isModule(plan) ? 'modules' : recipePlaces(plan);

/** Rejects when the signal aborts, and is no unhandled rejection if nobody waits for it any more. */
function interruption(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('Interrupted')), { once: true }));
  aborted.catch(() => undefined);
  return aborted;
}

/** Waits for work to end, but not longer than this. Not unref'd: stop() waits on it, so the process must stay up. */
async function settled(work: Promise<unknown> | undefined, atMostMs: number): Promise<void> {
  if (!work) return;
  let grace: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise(resolve => { grace = setTimeout(resolve, atMostMs); })]);
  clearTimeout(grace);
}

export class Scheduler {
  private timer?: ReturnType<typeof setInterval>;
  private wake?: ReturnType<typeof setTimeout>;
  private stopping = false;
  private onRequest = false;
  /** Runs of a process that is gone may still be on record as running. */
  private inherited = false;
  private readonly active = new Map<string, { run: string; controller: AbortController; work: Promise<void>; places: Places; name: string; recipe?: string }>();
  private readonly atWork = (run: string) => [...this.active.values()].some(entry => entry.run === run);
  /** What a run has to keep waits for a store that is busy: nobody would say later what came of it. */
  private readonly keep = <T>(work: () => T): Promise<T> => onceFree(work, () => !this.stopping);
  /** Runs somebody wants when there is room, in the order they were asked for (#238). A restart forgets them. */
  private readonly asked = new Map<string, Starter>();
  private looked = -Infinity;
  /** Since when the clock has been watched without a break, and without being put back. */
  private watched = -Infinity;
  private believed = false;
  /** What happens to schedules, for the ledger; the actor when it is not the caller. */
  note: (action: string, job: Pick<Job, 'id' | 'name' | 'profile' | 'module'>, detail?: Record<string, unknown>, actor?: Actor) => void = () => undefined;
  readonly pacer: SitePacer;
  private readonly modules: ModuleLane;
  /** Lets go of the files of old runs (retention.ts). */
  retention?: { look(goesOn: () => boolean): Promise<void> };
  /** Lets go of schedules that ran once (finished.ts). */
  finished?: { look(): void };
  /** Looks into the folders whose changes a due module waits for. */
  readonly folders = new WatchedFolders(() => this.lookAgain());
  /** Looks for files that set a schedule off. */
  readonly arrivals: FolderWatch;
  /** Pages, rounds and recipes at a time (schedules.pagesAtOnce), asked at every start. */
  pagesAtOnce = () => PAGES_AT_ONCE;
  /** Strategies at a time (collecting.atOnce): there are so many browsers for all of them, and each run needs one. */
  visitorsAtOnce = () => collectSettings({}).atOnce;
  /** Programs at a time (ecosystem.modulesAtOnce): code of a person's own, like a workflow module. */
  programsAtOnce = () => MODULES_AT_ONCE;

  /** Whether the browser is awake and the computer has its network, asked only while it may just have woken up. */
  settled: () => boolean = () => true;
  /** Whether it can be as late as the clock says (clockBack.ts). */
  believable: (now: number) => boolean = () => true;

  constructor(readonly store: ScheduleStore, private capture: Capture, readonly analyze?: Analyze,
    private ready = () => true, private now = Date.now, private timeout = DEADLINE, pace: Partial<Pace> = {}, private readonly runModule?: RunModule, modules: Partial<ModuleRules> = {}) {
    store.pace = { ...store.pace, ...pace };
    this.pacer = new SitePacer(store.visits);
    this.modules = new ModuleLane(store, this.pacer, modules, now, () => this.lookAgain());
    this.arrivals = new FolderWatch(store, now, () => this.lookAgain());
  }

  /** `onRequest`: a Waymark started for one run (`waymark run`) leaves the other schedules to whoever runs them. */
  start(onRequest = false) {
    if (this.timer || this.stopping) return;
    this.inherited = true;
    this.onRequest = onRequest;
    const unavailable = () => { if (!this.stopping) console.warn('Schedule store unavailable; will retry.'); };
    if (onRequest) { try { this.endInherited(); } catch { unavailable(); } return; }
    const poll = () => {
      try {
        this.endInherited();
        this.tick();
        // Age-based removal cannot be undone by bringBack when the wall clock is corrected.
        if (this.believed && Math.abs(this.now() - this.looked) <= UNWATCHED_MS) {
          this.finished?.look();
          this.retention?.look(() => !this.stopping && this.believed).catch(unavailable);
        }
      } catch { unavailable(); }
    };
    this.timer = setInterval(poll, LOOK_MS);
    this.timer.unref();
    poll();
  }

  /** Whoever had these runs is gone: this process holds the data folder now. The store may be busy just then, so it is tried until it is done. */
  private endInherited() {
    if (!this.inherited) return;
    this.store.abandon(this.now(), this.atWork);
    this.inherited = false;
  }

  /** A worker or a folder check finished. Reuse this poll's answers while dispatching what can run now. */
  private lookAgain() { if (!this.stopping) try { this.dispatch(); } catch { /* next poll retries */ } }
  /** Why one more run of this kind has to wait. */
  private full(plan: Plan): string | undefined {
    const places = placesFor(plan), running = [...this.active.values()].filter(run => run.places === places), busy = running.length;
    // Two runs of one script could write the same files.
    const twin = places === 'programs' ? running.find(run => run.recipe === plan.recipe!.id) : undefined;
    if (twin) return `The same automation is running, for the schedule "${twin.name}". Two runs of one script could write the same files. Try again when it has finished.`;
    if (recipeBusy(plan)) return 'Somebody runs it by hand at the moment. Two runs of one script could write the same files. Try again when that one has finished.';
    const { who, atOnce, setting } = places === 'visitors' ? { who: 'Strategies', atOnce: this.visitorsAtOnce(), setting: 'collecting.atOnce' } : places === 'programs' ? { who: 'Programs', atOnce: this.programsAtOnce(), setting: 'ecosystem.modulesAtOnce' } : { who: 'Schedule workers', atOnce: this.pagesAtOnce(), setting: 'schedules.pagesAtOnce' };
    return busy < atOnce ? undefined : `${who} busy: ${busy} at work, and ${setting} is ${atOnce}. Try again when one has finished, or raise the number in the settings.`;
  }
  /** Why a due workflow module has not started yet, by schedule. */
  get waiting(): ModuleLane['waiting'] { return this.modules.waiting; }

  tick() {
    this.folders.refresh();
    this.arrivals.look();
    this.dispatch();
  }

  /**
   * Notes that somebody looks at the clock. After a gap the computer has just woken up, or was just switched on: true until
   * its network is back, because a run that comes too early fails, and its time is used up.
   */
  private waking(now: number): boolean {
    if (Math.abs(now - this.looked) > UNWATCHED_MS) { this.watched = now; this.believed = false; }
    this.looked = now;
    return now - this.watched < (this.onRequest ? WAKING_ONE_MS : WAKING_MS) && !this.settled();
  }

  /** A clock that was ahead has put schedules off, until next year if that is what it said (clockBack.ts). */
  private believe(now: number) {
    if (this.believed || now - this.watched < BELIEVED_MS || !this.believable(now)) return;
    const back = this.store.bringBack(now);
    this.believed = true;
    if (back) console.warn(`The clock of this computer was ahead for a while. Schedules that are back at their next time: ${back}.`);
  }

  private dispatch() {
    if (this.stopping || this.onRequest || !this.ready()) return;
    const now = this.now(), waking = this.waking(now);
    this.believe(now);
    const due = waking ? [] : this.store.queue(now, this.atWork);
    let next = waking ? now + WAKING_LOOK_MS : Infinity;
    this.modules.onlyDue([...due.map(({ id }) => id), ...this.asked.keys()]);
    for (const job of due) {
      const watched = this.watchedBy(job), changed = !watched || this.folders.changed(watched.path, watched.since);
      // Somebody is looking; the next pass knows.
      if (changed === undefined) continue;
      const hold = holdOf(this.store, job, now, () => changed);
      if (hold && 'skip' in hold) { this.store.skip(job.id, now, hold.skip); continue; }
      if (this.active.has(job.id)) continue;
      if (hold) { next = Math.min(next, hold.at); continue; }
      if (isModule(job)) {
        const may = this.modules.mayStart(job);
        if (may === true) this.run(job.id, false, undefined, CLOCK); else next = Math.min(next, may.at ?? Infinity);
        continue;
      }
      if (this.full(job)) continue;
      if (!isPage(job)) { this.run(job.id, false, undefined, CLOCK); continue; }
      if (this.pacer.isBusy(this.store.placeOf(job)) || this.pacer.isOpen(profileOf(job))) continue;
      this.run(job.id, false, undefined, CLOCK);
    }
    next = Math.min(next, this.startAsked(now));
    // The gap ends between two polls: waiting for the poll would let a full pool fall behind its slots.
    clearTimeout(this.wake);
    if (this.timer && next < Infinity) this.wake = setTimeout(() => this.lookAgain(), next - now).unref();
  }

  /**
   * A run as soon as there is room for it, for whoever wants several at once: `run` refuses the third page. It keeps to
   * the gap between two visits of a site, and otherwise is a run by hand.
   */
  ask(id: string, by: Starter = starterOf(currentActor())): void {
    const plan = this.store.get(id);
    assertPlanAccess(plan, 'change');
    if (this.active.has(id)) throw new ScheduleError('Schedule already running.');
    if (!this.asked.has(id)) this.asked.set(id, by);
    this.lookAgain();
  }
  readonly isAsked = (id: string): boolean => this.asked.has(id);

  /** Starts what was asked for as far as there is room, and answers when to look again. */
  private startAsked(now: number): number {
    let next = Infinity;
    for (const [id, by] of [...this.asked]) {
      // Its time came meanwhile, or it was thrown away.
      if (this.active.has(id) || !['on', 'off'].includes(this.store.stateOf(id))) { this.asked.delete(id); continue; }
      const job: Job = { ...this.store.get(id), id };
      if (isModule(job)) {
        const may = this.modules.mayStart(job);
        if (may !== true) { next = Math.min(next, may.at ?? Infinity); continue; }
      } else if (this.full(job)) continue;
      if (isPage(job)) {
        const place = this.store.placeOf(job), turn = this.store.visits.turn(place, now);
        if (this.pacer.isBusy(place) || this.pacer.isOpen(profileOf(job))) continue;
        if (turn.at > now && turn.why === 'gap') { next = Math.min(next, turn.at); continue; }
      }
      this.asked.delete(id);
      try { this.run(id, true, undefined, by); }
      catch (error) {
        // The store was busy: it is still asked for.
        if (passes(error)) { this.asked.set(id, by); continue; }
        console.warn(`A run that was asked for did not start (${job.name}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return next;
  }

  /**
   * The store checks that the caller may use the plan; the visit, and what it hands the worker on to, is Waymark's own work.
   * `boxMs`: the run ends by then, whatever its own limit is. That is no failure: there is more to do. A paused schedule
   * runs too when somebody asks for it; the record says who did.
   */
  run(id: string, manual = true, boxMs?: number, by: Starter = starterOf(currentActor())) {
    if (this.stopping || !this.ready()) throw new ScheduleError('Browser paused or unavailable.');
    // One run per schedule: a lease that expired during sleep must not start a second run beside the first.
    if (this.active.has(id)) throw new ScheduleError('Schedule already running.');
    const plan = this.store.get(id);
    assertPlanAccess(plan, 'change');
    const full = isModule(plan) ? undefined : this.full(plan);
    if (full) throw new ScheduleError(full);
    return withoutAccess(() => this.begin({ ...plan, id }, manual, boxMs, by));
  }

  /** Runs a schedule as if its time had been noticed: only when it is due, and kept off by what keeps scheduled runs off. */
  async runDue(id: string, boxMs?: number): Promise<string | undefined> {
    this.endInherited();
    if (this.waking(this.now())) throw new ScheduleError('This computer has just woken up or started and is not connected yet. Try again in a moment.');
    const isDue = () => this.store.due(this.now(), this.atWork).includes(id);
    const watched = isDue() && this.watchedBy({ ...this.store.get(id), id }), changed = !watched || await this.folders.look(watched.path, watched.since);
    if (this.stopping || !isDue()) return undefined;
    const now = this.now(), plan = this.store.get(id), job = { ...plan, id };
    const hold = holdOf(this.store, job, now, () => changed);
    if (hold && 'at' in hold) throw new SitePaced(hold.place, now, { at: hold.at, why: 'gap' });
    if (hold) { this.store.skip(id, now, hold.skip); return undefined; }
    return this.run(id, false, boxMs);
  }

  /** The folder a schedule watches, and since when what is new in it counts. */
  private watchedBy(job: Job): { path: string; since: number } | undefined {
    const since = job.watch ? this.store.lastSuccess(job.id) : undefined;
    return since === undefined ? undefined : { path: job.watch!, since };
  }

  /** Ends a run now. What it has not kept by then is lost, like at the end of its time. */
  stopRun(id: string, by: Starter = starterOf(currentActor())): boolean {
    const plan = this.store.get(id);
    assertPlanAccess(plan, 'change');
    const entry = this.active.get(id);
    if (!entry) return this.asked.delete(id);
    try { this.store.stopping(entry.run, by); } catch { console.warn('Who stopped a run could not be written down. Check schedule storage.'); }
    this.note('schedule.stop', { ...plan, id }, { run: entry.run, stoppedBy: by });
    entry.controller.abort(STOPPED);
    return true;
  }

  private begin(plan: Job, manual: boolean, boxMs: number | undefined, by: Starter) {
    const { id } = plan, full = isModule(plan) ? this.modules.refusal(plan) : undefined, place = isPage(plan) ? this.store.placeOf(plan) : undefined;
    if (full) throw new ScheduleError(full);
    if (place && this.pacer.isBusy(place)) throw new ScheduleError('Another schedule is visiting this site. Try again when it has finished.');
    if (place && this.pacer.isOpen(profileOf(plan))) throw new ScheduleError(`Another schedule has a page open in profile ${profileOf(plan)}, and a profile reads one page at a time. Try again when it has finished.`);
    const own = place && plan.limitMinutes === undefined ? this.timeout : minutesOf(plan) * 60_000;
    // A time box is what this run was given for all it has to do, so for a module or a round it stands in for the usual limit.
    const box = boxMs === undefined ? undefined : place ? Math.min(boxMs, own) : boxMs, limit = box ?? own;
    const claim = this.store.claim(id, this.now(), manual, limit, by, this.watched);
    if (!claim) return;
    const { startedBy } = claim;
    this.note('schedule.run', plan, { run: claim.run, startedBy, ...(plan.enabled ? {} : { paused: true }) }, isBySchedule(startedBy) ? SYSTEM_ACTOR : undefined);
    const leave = place && this.pacer.enter(place, this.now(), profileOf(plan));
    const controller = new AbortController();
    const entry = { run: claim.run, controller, work: Promise.resolve(), places: placesFor(plan), name: plan.name, recipe: plan.recipe?.id };
    entry.work = (place && leave ? this.execute(claim as Claim & { job: PageJob }, controller, { scheduled: !manual, limit, boxed: box !== undefined && box < own }, place, leave)
      : isItems(claim.job) ? this.executeRound(claim as Claim & { job: ItemsJob }, controller, limit) : this.executeModule(claim as Claim & { job: ModuleJob }, controller, { manual, limit, boxed: box !== undefined }))
      .catch(() => console.warn('Could not save schedule result. Check schedule storage.'))
      .finally(() => {
        if (this.active.get(id) === entry) { this.active.delete(id); this.modules.end(id); }
        // A freed worker takes the next due schedule of a rested site now, not at the next poll.
        queueMicrotask(() => this.lookAgain());
      });
    this.active.set(id, entry);
    if (isModule(plan)) this.modules.begin(plan);
    return claim.run;
  }

  /** What is known by now of how a run was made. Where a profile leaves from is measured as its browser starts, so that is asked for at the end. */
  private madeWith({ job, made }: Claim): RunContext { const exit = this.store.exitCountry(job); return exit ? { ...made, exit } : made; }

  /** Writes down what came of a run, with the time it took from here on. */
  private recorder(claim: Claim) {
    const { job, run } = claim;
    const begin = performance.now();
    return (result: Result): Promise<void> => {
      const ended = this.now(), durationMs = Math.round(performance.now() - begin);
      return this.keep(() => this.store.complete(job.id, run, { durationMs, context: this.madeWith(claim), ...result }, ended));
    };
  }

  /** A module run: what it returns is the result, what it throws the failure. Its visits keep to the rules of the sites (visits.ts). */
  private async executeModule(claim: Claim & { job: ModuleJob }, controller: AbortController, { manual, limit, boxed }: { manual: boolean; limit: number; boxed: boolean }) {
    const { job, run } = claim, { signal } = controller;
    const keep = this.recorder(claim), complete = (result: Result) => keep({ pages: visits.pages, places: visits.places(), ...result });
    const visits = new RunVisits({
      pacer: this.pacer, ledger: this.store.visits, now: this.now, signal, manual, name: job.name, made: claim.made,
      placeOf: (url, profile) => this.store.placeOf({ url, profile }), pause: (place, refusal) => this.store.pause(claim, this.now(), refusal, place)
    });
    // A recipe ends itself at its deadline and hands over what it has read (#333), so it is called off only when it does not.
    const grace = Math.min(CLEANUP_GRACE, this.timeout), ends = isRecipe(job);
    const callOff = after(ends ? limit + grace : limit, () => controller.abort()), aborted = interruption(signal), deadline = this.now() + limit;
    let working: Promise<unknown> | undefined;
    // A module that ends by itself once its time box is over keeps what it has; the grace is the one it gets to close its tabs.
    const over = boxed || ends ? aborted.catch(async error => { await settled(working, grace); throw error; }) : aborted;
    over.catch(() => undefined);
    try {
      if (!this.runModule) throw new ScheduleError('Workflow modules are not available here.');
      const work = this.runModule(job, visits, signal, deadline, () => this.store.files.folder(job.id, run),
        { ...triggerOf(this.store, claim.cause), ...(ends ? { startedBy: claim.startedBy, behind: manual ? claim.startedBy : this.store.chain.behind(claim.cause?.follows) } : {}) });
      working = work.catch(() => undefined);
      const { value, moduleHash, draft } = await Promise.race([work, over]);
      const kept = await keepResult(value, job.id, run, this.store.files), turn = afterwards(value);
      // It has not ended: what comes after it waits until a person lets it go on, or gives it up.
      if (draft) { await complete({ ...kept, moduleHash, status: 'interrupted', code: 'GATED', recipeRun: draft.run, ...(draft.held ? { held: draft.held } : {}), message: draftText(draft.held, inEnglish()) }); return; }
      // Stopped by hand, or with Waymark: what it handed over in time is kept, like after a time box.
      const ended = turn.done ? '' : this.stopping ? 'Worker stopped.' : signal.reason === STOPPED ? STOPPED : '', code = turn.done ? 'DONE' : ended === STOPPED ? 'STOPPED' : undefined;
      await complete({ ...kept, ...turn, ...(signal.aborted ? { more: true } : {}), ...(code ? { code } : {}), ...(ended && !code ? { why: ENDED } : {}), moduleHash, status: ended ? 'interrupted' : 'succeeded', message: [ended, sentenceOf(kept),
        turn.done ? 'It says that its work is done for good, so the schedule is off.' : ''].filter(Boolean).join(' ') });
    } catch (error) {
      await complete(this.stopping ? { status: 'interrupted', message: 'Worker stopped.', why: ENDED }
        : signal.reason === STOPPED ? { status: 'interrupted', message: STOPPED, code: 'STOPPED' }
        : signal.aborted && boxed ? { status: 'interrupted', message: timeBoxOver(limit), code: 'TIME_BOX', more: true }
        : signal.aborted ? { status: 'failed', message: `Execution deadline exceeded: the module was still running after ${limit / 60_000} minutes (limitMinutes).`, code: 'DEADLINE' }
        : { status: 'failed', ...moduleFailure(error) });
    } finally {
      callOff();
      // Nothing can stop code that does not look at its signal; from here on its calls are refused.
      controller.abort();
      await settled(working, grace);
      await visits.leave();
    }
  }

  /**
   * A run that waited at its draft has ended after all (#504): somebody went on with it, or gave it up, where the recipe
   * keeps its runs. `came` says what of it, or throws why it failed, as a run of the schedule itself does. Without it the
   * run was stopped by hand, and for good if nobody had let it go on (`givenUpBy`).
   */
  async wentOn(recipe: string, recipeRun: string, { came, givenUpBy }: { came?: () => unknown; givenUpBy?: Starter }): Promise<void> {
    const waited = this.stopping ? undefined : this.store.drafted(recipe, recipeRun);
    if (!waited) return;
    const { plan, run } = waited, wentOnAt = new Date(this.now()).toISOString();
    let result: Result = { status: 'interrupted', message: STOPPED, code: 'STOPPED', ...(givenUpBy ? { stoppedBy: givenUpBy } : { wentOnAt }) };
    if (came) try {
      const kept = await keepResult(came(), plan, run, this.store.files);
      result = { ...kept, wentOnAt, status: 'succeeded', message: sentenceOf(kept) };
    } catch (error) { result = { wentOnAt, status: 'failed', ...moduleFailure(error) }; }
    await this.keep(() => this.store.wentOn(plan, run, result, this.now()));
    this.lookAgain();
  }

  /** A round over a list (rounds.ts). It stops by itself when its time is over, and every page it saw is kept. */
  private async executeRound(claim: Claim & { job: ItemsJob }, controller: AbortController, limit: number) {
    const { job } = claim, { signal } = controller, complete = this.recorder(claim);
    try {
      const { visits, more, places } = await visitRound(job, { store: this.store, pacer: this.pacer, capture: this.capture, now: this.now, signal, deadline: this.now() + limit, claim });
      const fresh = visits.filter(visit => visit.new).length, failed = visits.filter(({ outcome }) => outcome !== 'content').length;
      const ended = this.stopping ? 'Worker stopped.' : signal.reason === STOPPED ? STOPPED : '';
      await complete({ status: ended ? 'interrupted' : 'succeeded', ...(!ended ? {} : this.stopping ? { why: ENDED } : { code: 'STOPPED' }), result: { rows: visits }, rows: visits.length, pages: visits.length, round: { pages: visits.length, fresh, failed }, places, ...(more ? { more: true } : {}),
        message: [ended, visits.length ? `${visits.length} pages, ${fresh} with something new${failed ? `, ${failed} without content` : ''}.` : ended ? '' : 'Nothing new can be there yet.', more && !ended ? 'The time was over before all visits were made.' : ''].filter(Boolean).join(' ') });
    } catch (error) {
      await complete(this.stopping ? { status: 'interrupted', message: 'Worker stopped.', why: ENDED } : { status: 'failed', ...moduleFailure(error), ...(error instanceof SitePushback ? { code: 'SITE_PUSHBACK' } : {}) });
    }
  }

  private async execute(claim: Claim & { job: PageJob }, controller: AbortController, { scheduled, limit, boxed }: { scheduled: boolean; limit: number; boxed: boolean }, place: Place, leave: (now?: number) => void) {
    const { job } = claim;
    const { signal } = controller;
    const complete = this.recorder(claim);
    let facts: (Insights & { source: string; observedAt: string; objectKey: string }) | undefined;
    // What was being done says why it failed, unless the error knows better.
    let failure = new RunEnded('Browser collection failed. See the task audit.', { code: 'NOT_COLLECTED' });
    const began = performance.now(), within = (ms: number) => after(ms, () => controller.abort());
    let callOff = within(limit);
    const aborted = interruption(signal);
    let capturing: Promise<unknown> | undefined;
    try {
      if (job.instruction && !this.analyze) {
        failure = new RunEnded('Local model not configured.', { code: 'NO_MODEL' });
        throw failure;
      }
      const capture = this.capture(job, signal, claim.made);
      // The site is free once the visit ends; what follows, such as the analysis, does not touch it.
      // Analysis may still be running when the ledger write fails. Handle the rejection here, before cleanup awaits it.
      capturing = capture.catch(() => undefined).then(() => leave(this.now()))
        .catch(() => console.warn('Could not record schedule visit. Check schedule storage.'));
      const sample = await Promise.race([capture, aborted]);
      const observed = this.now(), left = limit - (performance.now() - began);
      // The page has been read. What waits for the store from here on is no longer the run's time; a model has what is left of it.
      callOff();
      if (!sample.text.trim()) throw new Error('Empty page');
      await this.keep(() => this.store.visits.accepted(place, profileOf(job), observed));
      const features = measure(sample);
      const source = series(job, sample);
      const prior = await this.keep(() => this.store.prior(claim, source, scheduled));
      const objectKey = createHash('sha256').update(sample.url).digest('hex');
      facts = { source, features, observedAt: new Date(observed).toISOString(), objectKey,
        windows: compare(observed, features, prior), change: changes(observed, features, prior) };
      failure = new RunEnded('Local model failed; observations retained.', { code: 'MODEL_FAILED' });
      const reference = job.instruction ? await this.keep(() => this.store.reference(job, source)) : undefined;
      if (job.instruction) callOff = within(left);
      const analysis = job.instruction ? await Promise.race([this.analyze!(job, sample, facts, signal, reference), aborted]) : undefined;
      callOff();
      signal.throwIfAborted();
      failure = new RunEnded('The result could not be saved. Check schedule storage.', { code: 'NOT_SAVED' });
      await complete({ ...facts, pages: 1, status: 'succeeded', analysis, excerpt: excerptOf(sample), message: features.characters + ' chars / ' + features.lines + ' lines' });
    } catch (error) {
      const ended = signal.reason === STOPPED ? { message: STOPPED, code: 'STOPPED' } : signal.aborted && boxed ? { message: timeBoxOver(limit), code: 'TIME_BOX', more: true } : undefined;
      const failed = error instanceof ScheduleError ? error : failure;
      let why = this.stopping ? ENDED : ended ? undefined : signal.aborted ? LATE : whyOf(failed), message = this.stopping ? 'Worker stopped.' : ended ? ended.message : signal.aborted ? `Execution deadline exceeded: the page was not done after ${Math.round(limit / 6000) / 10} minutes (limitMinutes).` : failed.message;
      if (error instanceof SitePushback) {
        const rest = await this.keep(() => this.store.pause(claim, this.now(), { reason: error.reason, profile: profileOf(job) }));
        message += ` Other schedules for ${restingPages(place, rest)} rest until ${new Date(rest.until).toISOString()}.`;
        if (!this.stopping) why = { code: 'SITE_REFUSED', values: { reason: error.reason, pages: restingPages(place, rest), until: new Date(rest.until).toISOString() } };
      }
      const code = ended?.code ?? (error instanceof SitePushback ? 'SITE_PUSHBACK' : error instanceof WaymarkError || error instanceof PageFailed ? error.code : undefined);
      // The limit on external browsers is a setting, and the error says who has them.
      if (code === 'ENGINE_BUSY' || code === 'HOST_STARVED') [why, message] = [undefined, error instanceof WaymarkError && error.data.reason === SLOTS_BUSY ? error.message : message + ' This computer is overloaded; the page is not at fault.'];
      await complete({ ...facts, pages: 1, status: this.stopping || ended ? 'interrupted' : 'failed', ...(code ? { code } : {}), ...(why ? { why } : {}), ...(!ended && error instanceof PageFailed && error.netError ? { netError: error.netError } : {}), ...(ended?.more ? { more: true } : {}), message });
    } finally {
      callOff();
      // The answer does not wait for an aborted capture, but the worker slot does, briefly: its tab gets closed
      // before the same schedule can run again or the store closes.
      await settled(capturing, Math.min(CLEANUP_GRACE, this.timeout));
      leave(capturing && this.now());
    }
  }

  /** Runs in progress now. */
  running() { return this.active.size; }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    // Runs that end because Waymark ends are nobody's trouble.
    this.store.onComplete = undefined;
    clearInterval(this.timer);
    clearTimeout(this.wake);
    this.arrivals.stop();
    const pending = [...this.active.values()];
    for (const task of pending) task.controller.abort();
    await Promise.allSettled(pending.map(task => task.work));
    await this.store.files.settled();
    this.store.close();
  }
}
