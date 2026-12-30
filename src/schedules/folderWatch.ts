import { StandingThread } from '../core/thread.js';
import { lookInto, MOST_FILES, notReady, type Look, type Seen } from './folderLook.js';
import { ScheduleRefused, type Job, type Plan } from './plan.js';
import { recipeRoom } from './recipePlans.js';
import type { ScheduleStore } from './store.js';

/** Files are complete when nothing has changed for so long. */
export const SETTLE_MS = 10_000;
/** A folder in which something changes all the time gives what is complete after this long. */
const UNREST_MS = 5 * 60_000;
/** A look into a folder that takes long is repeated less often: it may take a twentieth of the time. */
const SHARE = 20;
/** A share that is gone answers after a minute or never. */
const PATIENCE_MS = 120_000;
const LOOK = new URL('./folderLook.js', import.meta.url).href;
type Watched = NonNullable<Plan['arrives']>;

/** Why a schedule that waits for files does not get any. */
export type FolderWait = { code: 'NO_FOLDER'; folder: string; why: string } | { code: 'OWN_FILES'; times: number };
interface State { key: string; next: number; looking: boolean; /** The folder as it was when nothing in it was new. */ quiet?: string; /** New files that may not be complete, as they were at the last look, and since when there are some. */ open?: { marks: Map<string, string>; at: number; since: number }; own: number }

const why = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? ((error as Error).name === 'TimeoutError' ? 'ETIMEDOUT' : 'UNKNOWN');
const patience = (): AbortSignal => AbortSignal.timeout(PATIENCE_MS);
const markOf = ([, size, at]: Seen): string => `${size} ${at}`;

/** How a folder is read: in a thread beside the one that answers, and one that takes long in a thread of its own, so that a share that is gone holds up nobody. */
export interface Eyes { look(...asked: Parameters<typeof lookInto>): Promise<Look>; notReady(...asked: Parameters<typeof notReady>): Promise<string[]> }
const looks = new StandingThread();
const EYES: Eyes = { look: (...asked) => looks.until<typeof lookInto>(patience(), LOOK, 'lookInto', ...asked), notReady: (...asked) => looks.until<typeof notReady>(patience(), LOOK, 'notReady', ...asked) };

/** What is in a folder now, for a schedule that begins to watch it. */
export async function takeStock({ folder, pattern }: Watched): Promise<Look> {
  try { return await EYES.look(folder, pattern); }
  catch (error) {
    const reason = why(error), about = { folder, why: reason };
    if (reason === 'ENOENT') throw new ScheduleRefused(`There is no folder ${folder}. A folder whose name has spaces needs quotes in a sentence.`, 'NO_SUCH_FOLDER', about);
    if (reason === 'TOO_MANY_FILES') throw new ScheduleRefused(`There are more than ${MOST_FILES} files in ${folder}, too many to look at again and again. Name a pattern that fits fewer of them, or a folder for new files alone.`, 'FOLDER_CLOSED', about);
    if (reason === 'ENOTDIR') throw new ScheduleRefused(`${folder} is a file. Name the folder it lies in, and the file as the pattern.`, 'NO_SUCH_FOLDER', about);
    throw new ScheduleRefused(`The folder ${folder} cannot be read: ${reason}.`, 'FOLDER_CLOSED', about);
  }
}

/** Looks into the folders again and again, and sets off the schedules whose files are complete. */
export class FolderWatch {
  private readonly states = new Map<string, State>();
  readonly waiting = new Map<string, FolderWait>();
  eyes = EYES;
  private again?: ReturnType<typeof setTimeout>;
  private ended = false;

  /** `ready`: files have come, and a schedule is due. */
  constructor(private readonly store: ScheduleStore, private readonly now: () => number, private readonly ready: () => void) {}

  /** At every poll. A folder has one look at a time. */
  look(): void {
    if (this.ended) return;
    const jobs = this.store.arriving(), now = this.now();
    for (const id of this.states.keys()) if (!jobs.some(job => job.id === id)) { this.states.delete(id); this.waiting.delete(id); }
    for (const job of jobs) {
      const key = JSON.stringify(job.arrives);
      let state = this.states.get(job.id);
      if (state?.key !== key) this.states.set(job.id, state = { key, next: now, looking: false, own: 0 });
      // A turn that is further away than any was set by a clock that was ahead.
      if (!state.looking && (state.next <= now || state.next > now + SHARE * PATIENCE_MS + SETTLE_MS)) void this.lookAt(job, state);
    }
  }
  stop(): void { this.ended = true; clearTimeout(this.again); }
  /** How many looks are under way. */
  get looking(): number { return [...this.states.values()].filter(({ looking }) => looking).length; }

  private async lookAt(job: Job, state: State): Promise<void> {
    const { folder, pattern } = job.arrives!, began = performance.now(), quiet = this.store.arrivals.placeOf(job.id) === undefined ? undefined : state.quiet;
    state.looking = true;
    const look = await this.eyes.look(folder, pattern, quiet).catch(error => {
      if (!this.isOver(job, state)) this.waiting.set(job.id, { code: 'NO_FOLDER', folder, why: why(error) });
      return undefined;
    });
    const took = performance.now() - began;
    if (look && !this.isOver(job, state)) try {
      if (this.waiting.get(job.id)?.code === 'NO_FOLDER') this.waiting.delete(job.id);
      if (look.files) await this.judge(job, state, look);
    } catch { /* The store was busy, or the schedule is gone. The next look is as good. */ }
    state.looking = false;
    state.next = this.now() + (state.open ? SETTLE_MS : SHARE * Math.round(took));
    if (state.open && !this.ended) { clearTimeout(this.again); this.again = setTimeout(() => { try { this.look(); } catch { /* the next poll looks again */ } }, SETTLE_MS).unref(); }
  }
  private isOver(job: Job, state: State): boolean { return this.ended || this.states.get(job.id) !== state; }

  /** Files that came together go to one run: it starts when all of them have been as they are for a while. */
  private async judge(job: Job, state: State, look: Look): Promise<void> {
    const news = this.store.arrivals.news(job.id, look), now = this.now(), before = state.open && state.open.at <= now ? state.open : undefined;
    if (!news.length) { state.open = undefined; state.quiet = look.digest; return; }
    const marks = new Map(news.map(file => [file[0], markOf(file)])), same = news.filter(file => before?.marks.get(file[0]) === markOf(file)), quiet = same.length === news.length && before!.marks.size === news.length;
    state.open = { marks, at: quiet ? before!.at : now, since: before?.since ?? now };
    const restless = now - state.open.since > UNREST_MS;
    if (!restless && !(quiet && now - state.open.at >= SETTLE_MS)) return;
    const busy = new Set(await this.eyes.notReady(job.arrives!.folder, same.map(([name]) => name)));
    if (this.isOver(job, state) || busy.size && !restless) return;
    this.take(job, state, same.filter(([name]) => !busy.has(name)), news.length);
  }

  private take(job: Job, state: State, files: Seen[], all: number): void {
    if (!files.length) return;
    const now = this.now(), own = this.store.arrivals.ownWork(job.id, files) ? state.own + 1 : 0, rest = own < 2 ? 0 : Math.min(60, 2 ** (own - 1)) * 60_000;
    const taken = this.store.arrived(job, files, now + rest, recipeRoom(job));
    if (!taken) return;
    state.own = own;
    // A run that writes into the folder it watches would start itself for ever.
    if (rest) this.waiting.set(job.id, { code: 'OWN_FILES', times: own }); else if (this.waiting.get(job.id)?.code === 'OWN_FILES') this.waiting.delete(job.id);
    if (taken === all) state.open = undefined;
    this.ready();
  }
}

/**
 * For a process that looks once and ends (app/due.ts). It cannot wait for a second look, so what was written a moment ago
 * is left for the next one. Answers how many files are not complete.
 */
export function lookOnce(store: ScheduleStore, job: Job, now: number): number {
  const { folder, pattern } = job.arrives!, news = store.arrivals.news(job.id, lookInto(folder, pattern)), old = news.filter(([, , at]) => Math.abs(now - at) >= SETTLE_MS);
  const busy = new Set(notReady(folder, old.map(([name]) => name))), files = old.filter(([name]) => !busy.has(name));
  if (files.length) store.arrived(job, files, now);
  return news.length - files.length;
}
