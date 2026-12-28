import { createHash } from 'node:crypto';
import { currentActor, SYSTEM_ACTOR, type Actor } from '../audit/Actor.js';
import { SLOTS_BUSY } from '../browser/engine/slotsBusy.js';
import { withoutAccess } from '../core/auth/access.js';
import { collectSettings } from '../core/collectOptions.js';
import { PAGES_AT_ONCE } from '../core/scheduleOptions.js';
import { WaymarkError } from '../errors.js';
import { changes, compare, measure, type Analyze, type Insights } from './analysis.js';
import { SitePacer, type Pace } from './pacing.js';
import { afterwards, moduleFailure, type RunModule } from './module.js';
import { excerptOf, keepResult } from './results.js';
import { ModuleLane, type ModuleRules } from './moduleLane.js';
import { isItems, isModule, isPage, isRecipe, minutesOf, PAGE_MINUTES, ScheduleError, SitePushback, type Capture, type ItemsJob, type Job, type ModuleJob, type PageJob, type Plan } from './plan.js';
import { PageFailed } from './failure.js';
import { visitRound } from './rounds.js';
import type { Place } from './ledger.js';
import { hasVisitors } from './recipePlans.js';
import { CLOCK, starterOf, type Starter } from './starter.js';
import { assertPlanAccess, profileOf, series, type Claim, type ScheduleStore } from './store.js';
import { restingPages, RunVisits, SitePaced } from './visits.js';
import { holdOf } from './due.js';
import { WatchedFolders } from './watched.js';

const DEADLINE = PAGE_MINUTES * 60_000;
/** After an abort, how long a capture may take to close its tab before the worker slot is released anyway (at most the run's own deadline). */
const CLEANUP_GRACE = 10_000;
/** The longest a timer can wait; a longer one would fire at once. */
const TIMER_MAX = 2 ** 31 - 1;
/** The schedules are looked at every 15 seconds. Between two looks further apart than this nobody watched the clock: Waymark was paused, or the computer slept. */
const LOOK_MS = 15_000, UNWATCHED_MS = 60_000;
/** Why a run was ended by hand, on its signal and in its record. */
const STOPPED = 'Stopped by hand.';
const timeBoxOver = (ms: number) => `The time box of ${Math.round(ms / 6000) / 10} minutes was over before the run was.`;

/**
 * Whose places a run takes. Workflow modules have their own (moduleLane.ts), and so have the strategies (#330): they read
 * with visitors, for longer than a page takes, and must not keep an account's pages and recipes from their times.
 */
type Places = 'modules' | 'visitors' | 'pages';
const placesFor = (plan: Plan): Places => isModule(plan) ? 'modules' : hasVisitors(plan) ? 'visitors' : 'pages';

/** Like setTimeout, for any length; answers with what calls it off. */
function after(ms: number, work: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const wait = (left: number) => { timer = setTimeout(() => left > TIMER_MAX ? wait(left - TIMER_MAX) : work(), Math.min(left, TIMER_MAX)); };
  wait(ms);
  return () => clearTimeout(timer);
}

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
  private readonly active = new Map<string, { run: string; controller: AbortController; work: Promise<void>; places: Places }>();
  /** Runs somebody wants when there is room, in the order they were asked for (#238). A restart forgets them. */
  private readonly asked = new Map<string, Starter>();
  private looked = -Infinity;
  /** Since when the clock has been watched without a break. */
  private watched = -Infinity;
  /** What happens to schedules, for the ledger; the actor when it is not the caller. */
  note: (action: string, job: Pick<Job, 'id' | 'name' | 'profile' | 'module'>, detail?: Record<string, unknown>, actor?: Actor) => void = () => undefined;
  readonly pacer: SitePacer;
  private readonly modules: ModuleLane;
  /** Lets go of the files of old runs (retention.ts). */
  retention?: { look(goesOn: () => boolean): Promise<void> };
  /** Looks into the folders that schedules watch. */
  readonly folders = new WatchedFolders(() => this.lookAgain());
  /** Pages, rounds and recipes at a time (schedules.pagesAtOnce), asked at every start. */
  pagesAtOnce = () => PAGES_AT_ONCE;
  /** Strategies at a time (collecting.atOnce): there are so many browsers for all of them, and each run needs one. */
  visitorsAtOnce = () => collectSettings({}).atOnce;

  constructor(readonly store: ScheduleStore, private capture: Capture, readonly analyze?: Analyze,
    private ready = () => true, private now = Date.now, private timeout = DEADLINE, pace: Partial<Pace> = {}, private readonly runModule?: RunModule, modules: Partial<ModuleRules> = {}) {
    store.pace = { ...store.pace, ...pace };
    this.pacer = new SitePacer(store.visits);
    this.modules = new ModuleLane(store, this.pacer, modules, now, () => this.lookAgain());
  }

  /** `onRequest`: a Waymark started for one run (`waymark run`) leaves the other schedules to whoever runs them. */
  start(onRequest = false) {
    if (this.timer || this.stopping) return;
    // Whoever had these runs is gone: this process holds the data folder now.
    if (!this.active.size) this.store.abandon(this.now());
    this.onRequest = onRequest;
    if (onRequest) return;
    const poll = () => {
      const unavailable = () => { if (!this.stopping) console.warn('Schedule store unavailable; will retry.'); };
      this.retention?.look(() => !this.stopping).catch(unavailable);
      try { this.tick(); } catch { unavailable(); }
    };
    this.timer = setInterval(poll, LOOK_MS);
    this.timer.unref();
    poll();
  }

  /** A worker or a folder check finished. Reuse this poll's answers while dispatching what can run now. */
  private lookAgain() { if (!this.stopping) try { this.dispatch(); } catch { /* next poll retries */ } }
  /** Why one more run of this kind has to wait. */
  private full(plan: Plan): string | undefined {
    const places = placesFor(plan), busy = [...this.active.values()].filter(run => run.places === places).length;
    const { who, atOnce, setting } = places === 'visitors' ? { who: 'Strategies', atOnce: this.visitorsAtOnce(), setting: 'collecting.atOnce' } : { who: 'Schedule workers', atOnce: this.pagesAtOnce(), setting: 'schedules.pagesAtOnce' };
    return busy < atOnce ? undefined : `${who} busy: ${busy} at work, and ${setting} is ${atOnce}. Try again when one has finished, or raise the number in the settings.`;
  }
  /** Why a due workflow module has not started yet, by schedule. */
  get waiting(): ModuleLane['waiting'] { return this.modules.waiting; }

  tick() {
    this.folders.refresh();
    this.dispatch();
  }

  private dispatch() {
    if (this.stopping || this.onRequest || !this.ready()) return;
    const now = this.now();
    if (now - this.looked > UNWATCHED_MS) this.watched = now;
    this.looked = now;
    let next = Infinity;
    const due = this.store.queue(now);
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
      catch (error) { console.warn(`A run that was asked for did not start (${job.name}): ${error instanceof Error ? error.message : String(error)}`); }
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
    const isDue = () => this.store.due(this.now()).includes(id);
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
    this.store.stopping(entry.run, by);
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
    this.note('schedule.run', plan, { run: claim.run, startedBy, ...(plan.enabled ? {} : { paused: true }) }, ['clock', 'catch-up'].includes(startedBy.by) ? SYSTEM_ACTOR : undefined);
    const leave = place && this.pacer.enter(place, this.now(), profileOf(plan));
    const controller = new AbortController();
    const entry = { run: claim.run, controller, work: Promise.resolve(), places: placesFor(plan) };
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

  /** A module run: what it returns is the result, what it throws the failure. Its visits keep to the rules of the sites (visits.ts). */
  private async executeModule(claim: Claim & { job: ModuleJob }, controller: AbortController, { manual, limit, boxed }: { manual: boolean; limit: number; boxed: boolean }) {
    const { job, run } = claim, { signal } = controller, begin = performance.now();
    const complete = (result: Parameters<ScheduleStore['complete']>[2]) =>
      this.store.complete(job.id, run, { durationMs: Math.round(performance.now() - begin), pages: visits.pages, places: visits.places(), ...result }, this.now());
    const visits = new RunVisits({
      pacer: this.pacer, ledger: this.store.visits, now: this.now, signal, manual, name: job.name,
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
      const work = this.runModule(job, visits, signal, deadline, () => this.store.files.folder(job.id, run));
      working = work.catch(() => undefined);
      const { value, moduleHash } = await Promise.race([work, over]);
      const kept = await keepResult(value, job.id, run, this.store.files), turn = afterwards(value);
      // Stopped by hand, or with Waymark: what it handed over in time is kept, like after a time box.
      const ended = turn.done ? '' : this.stopping ? 'Worker stopped.' : signal.reason === STOPPED ? STOPPED : '', code = turn.done ? 'DONE' : ended === STOPPED ? 'STOPPED' : undefined;
      complete({ ...kept, ...turn, ...(signal.aborted ? { more: true } : {}), ...(code ? { code } : {}), moduleHash, status: ended ? 'interrupted' : 'succeeded', message: [ended, kept.summary ?? (kept.rows !== undefined ? `${kept.rows} rows` : kept.result === undefined ? 'The module returned nothing.' : 'The module finished.'),
        turn.done ? 'It says that its work is done for good, so the schedule is off.' : ''].filter(Boolean).join(' ') });
    } catch (error) {
      complete(this.stopping ? { status: 'interrupted', message: 'Worker stopped.' }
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

  /** A round over a list (rounds.ts). It stops by itself when its time is over, and every page it saw is kept. */
  private async executeRound(claim: Claim & { job: ItemsJob }, controller: AbortController, limit: number) {
    const { job, run } = claim, { signal } = controller, begin = performance.now();
    const complete = (result: Parameters<ScheduleStore['complete']>[2]) => this.store.complete(job.id, run, { durationMs: Math.round(performance.now() - begin), ...result }, this.now());
    try {
      const { visits, more, places } = await visitRound(job, { store: this.store, pacer: this.pacer, capture: this.capture, now: this.now, signal, deadline: this.now() + limit, claim });
      const fresh = visits.filter(visit => visit.new).length, failed = visits.filter(({ outcome }) => outcome !== 'content').length;
      const ended = this.stopping ? 'Worker stopped.' : signal.reason === STOPPED ? STOPPED : '';
      complete({ status: ended ? 'interrupted' : 'succeeded', ...(ended && !this.stopping ? { code: 'STOPPED' } : {}), result: { rows: visits }, rows: visits.length, pages: visits.length, round: { pages: visits.length, fresh, failed }, places, ...(more ? { more: true } : {}),
        message: [ended, visits.length ? `${visits.length} pages, ${fresh} with something new${failed ? `, ${failed} without content` : ''}.` : ended ? '' : 'Nothing new can be there yet.', more && !ended ? 'The time was over before all visits were made.' : ''].filter(Boolean).join(' ') });
    } catch (error) {
      complete(this.stopping ? { status: 'interrupted', message: 'Worker stopped.' } : { status: 'failed', ...moduleFailure(error), ...(error instanceof SitePushback ? { code: 'SITE_PUSHBACK' } : {}) });
    }
  }

  private async execute(claim: Claim & { job: PageJob }, controller: AbortController, { scheduled, limit, boxed }: { scheduled: boolean; limit: number; boxed: boolean }, place: Place, leave: (now?: number) => void) {
    const { job, run } = claim;
    const { signal } = controller;
    const begin = performance.now();
    const duration = () => Math.round(performance.now() - begin);
    let facts: (Insights & { source: string; observedAt: string; objectKey: string }) | undefined;
    let failure = 'Browser collection failed. See the task audit.';
    const callOff = after(limit, () => controller.abort());
    const aborted = interruption(signal);
    let capturing: Promise<unknown> | undefined;
    try {
      if (job.instruction && !this.analyze) {
        failure = 'Local model not configured.';
        throw new ScheduleError(failure);
      }
      const capture = this.capture(job, signal);
      // The site is free once the visit ends; what follows, such as the analysis, does not touch it.
      // Analysis may still be running when the ledger write fails. Handle the rejection here, before cleanup awaits it.
      capturing = capture.catch(() => undefined).then(() => leave(this.now()))
        .catch(() => console.warn('Could not record schedule visit. Check schedule storage.'));
      const sample = await Promise.race([capture, aborted]);
      const observed = this.now();
      if (!sample.text.trim()) throw new Error('Empty page');
      this.store.visits.accepted(place, profileOf(job), observed);
      const features = measure(sample);
      const source = series(job, sample);
      const prior = this.store.prior(claim, source, scheduled);
      const objectKey = createHash('sha256').update(sample.url).digest('hex');
      facts = { source, features, observedAt: new Date(observed).toISOString(), objectKey,
        windows: compare(observed, features, prior), change: changes(observed, features, prior) };
      failure = 'Local model failed; observations retained.';
      const analysis = job.instruction ? await Promise.race([
        this.analyze!(job, sample, facts, signal, this.store.reference(job, source)), aborted
      ]) : undefined;
      signal.throwIfAborted();
      this.store.complete(job.id, run, { ...facts, durationMs: duration(), pages: 1, status: 'succeeded', analysis, excerpt: excerptOf(sample),
        message: features.characters + ' chars / ' + features.lines + ' lines' }, this.now());
    } catch (error) {
      const ended = signal.reason === STOPPED ? { message: STOPPED, code: 'STOPPED' } : signal.aborted && boxed ? { message: timeBoxOver(limit), code: 'TIME_BOX', more: true } : undefined;
      let message = this.stopping ? 'Worker stopped.' : ended ? ended.message : signal.aborted ? `Execution deadline exceeded: the page was not done after ${Math.round(limit / 6000) / 10} minutes (limitMinutes).` : error instanceof ScheduleError ? error.message : failure;
      if (error instanceof SitePushback) {
        const rest = this.store.pause(claim, this.now(), { reason: error.reason, profile: profileOf(job) });
        message += ` Other schedules for ${restingPages(place, rest)} rest until ${new Date(rest.until).toISOString()}.`;
      }
      const code = ended?.code ?? (error instanceof SitePushback ? 'SITE_PUSHBACK' : error instanceof WaymarkError || error instanceof PageFailed ? error.code : undefined);
      // The limit on external browsers is a setting, and the error says who has them.
      if (code === 'ENGINE_BUSY' || code === 'HOST_STARVED') message = error instanceof WaymarkError && error.data.reason === SLOTS_BUSY ? error.message : message + ' This computer is overloaded; the page is not at fault.';
      this.store.complete(job.id, run, { ...facts, durationMs: duration(), pages: 1, status: this.stopping || ended ? 'interrupted' : 'failed', ...(code ? { code } : {}), ...(!ended && error instanceof PageFailed && error.netError ? { netError: error.netError } : {}), ...(ended?.more ? { more: true } : {}), message }, this.now());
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
    const pending = [...this.active.values()];
    for (const task of pending) task.controller.abort();
    await Promise.allSettled(pending.map(task => task.work));
    await this.store.files.settled();
    this.store.close();
  }
}
