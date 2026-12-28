import { AsyncLocalStorage } from 'node:async_hooks';
import { abortableSleep, throwIfUserAborted } from '../core/abortRegistry.js';
import type { Place, VisitLedger } from './ledger.js';
import { ScheduleError } from './plan.js';
export { DEFAULT_PACE, type Pace } from './pace.js';

/** What one visit takes of a site's time: the gap before it and the page itself. Pools give each member one such slot. */
export const VISIT_MS = 60_000;

/** How often a run that has a site looks whether the gap after the last visit is over. Agents visit too, and lengthen it. */
const GAP_POLL_MS = 250;

/** Whoever has or waits for something here: one object for each run. `name` is for messages. */
export interface Visitor { readonly name?: string }
/**
 * Something that is had by one visitor at a time. A site is kept until the run ends; a profile (`call`) only for one
 * call to the browser, so it is free again as soon as that call is, whatever else its run waits for.
 */
interface Held { by: Visitor; call: boolean }
/** `during`: the call to the browser this wait is part of, if it is. That call cannot end before the wait does. */
interface Waiting { by: Visitor; key: string; call: boolean; during?: Held; granted: (held: Held) => void; refused: (error: unknown) => void }

/** Two runs would have waited for each other. The one whose wait closed the circle gets this, and the others go on. */
export class SiteDeadlock extends ScheduleError {
  readonly code = 'SITE_DEADLOCK';
  readonly origin: string;
  constructor(place: Pick<Place, 'site' | 'origin'>, holder?: string) {
    super(`site_deadlock. ${holder ? `"${holder}"` : 'Another run'} is on ${place.site} until it ends, and it cannot go on before this run ends, so both would wait for ever. This run was not let onto ${place.site}; the sites it has are free again when it ends.`);
    this.origin = place.origin;
  }
}

/**
 * Lets one visit at a time onto each site through each exit, and one page at a time into each profile. Who is where now
 * lives here; when the next may come is read from the visits themselves (ledger.ts), so a restart forgets nothing.
 *
 * Runs may keep one site and wait for the next (#218). Who waits is served in the order of arrival, and a wait that would
 * close a circle of runs is refused when it begins. Nothing later can close one: what is given back goes to the first in
 * line, for whom everybody behind was waiting already.
 */
export class SitePacer {
  private readonly held = new Map<string, Held>();
  /** In the order of arrival, for all sites and profiles together. */
  private waiting: Waiting[] = [];
  private readonly inCall = new AsyncLocalStorage<Held>();

  constructor(private readonly ledger: VisitLedger) {}

  private siteKey(place: Place) { return `site ${this.ledger.keyOf(place)}`; }
  /** Whether somebody is on the site; whoever waits for it comes first when it is free, so it is never free while someone waits. */
  isBusy(place: Place) { return this.held.has(this.siteKey(place)); }
  /** Whether a schedule has a page open in this profile. */
  isOpen(profile: string) { return this.held.has(profileKey(profile)); }

  /** Takes the site, and the profile where one is named; answers with what gives them back, once. `now` is when the visit ended. */
  enter(place: Place, at: number, profile?: string): (now?: number) => void {
    const keys = [this.siteKey(place), ...(profile === undefined ? [] : [profileKey(profile)])], by: Visitor = {};
    if (keys.some(key => this.held.has(key))) throw new ScheduleError('Another schedule is visiting this site. Try again when it has finished.');
    // Such a visit takes all it needs at once and waits for nothing, so it can be part of no circle.
    const mine = keys.map(key => { const held = { by, call: true }; this.held.set(key, held); return { key, held }; });
    return now => {
      if (this.held.get(mine[0].key) !== mine[0].held) return;
      try { if (now !== undefined) this.ledger.left(place, at, now, profile); }
      finally { for (const { key, held } of mine) this.free(key, held); }
    };
  }

  /**
   * Enters a site from inside a run: once those who came before have left and the gap is over, before any schedule that
   * has not started. Throws SiteDeadlock instead of waiting for somebody who, in the end, waits for this run.
   */
  async take(place: Place, now: () => number, signal: AbortSignal, by: Visitor = {}, gap = true): Promise<(now?: number) => void> {
    const key = this.siteKey(place), held = await this.obtain({ by, key, call: false }, signal, holder => new SiteDeadlock(place, holder));
    try {
      for (let left; gap && (left = this.ledger.gapOf(place, now()) - now()) > 0;) await abortableSleep(Math.min(left, GAP_POLL_MS), signal);
      throwIfUserAborted(signal);
    } catch (error) { this.free(key, held); throw error; }
    const at = now();
    return left => {
      if (this.held.get(key) !== held) return;
      try { if (left !== undefined) this.ledger.left(place, at, left); }
      finally { this.free(key, held); }
    };
  }

  /** Runs one call that opens a page in a profile, when no other schedule has one open there. */
  async alone<T>(profile: string, signal: AbortSignal, work: () => Promise<T>, by: Visitor = {}): Promise<T> {
    const key = profileKey(profile), held = await this.obtain({ by, key, call: true }, signal, holder => new ScheduleError(`${holder ? `"${holder}"` : 'Another run'} has a page open in profile ${profile} and cannot go on before this run ends.`));
    try {
      throwIfUserAborted(signal);
      return await this.inCall.run(held, work);
    } finally { this.free(key, held); }
  }

  /** The run is over: it waits for nothing any more, and nothing is held for it, not even by a call that never came back. */
  forget(by: Visitor): void {
    const gone = this.waiting.filter(wait => wait.by === by);
    this.waiting = this.waiting.filter(wait => wait.by !== by);
    for (const wait of gone) wait.refused(new ScheduleError('The run is over.'));
    for (const [key, held] of [...this.held]) if (held.by === by) this.free(key, held);
  }

  /** Has it at once when it is free; otherwise stands in line. Checking and taking are one step. */
  private async obtain({ by, key, call }: Pick<Waiting, 'by' | 'key' | 'call'>, signal: AbortSignal, deadlock: (holder?: string) => Error): Promise<Held> {
    throwIfUserAborted(signal);
    const holder = this.held.get(key);
    if (!holder) return this.give(key, { by, call });
    let stop = () => {};
    try {
      return await new Promise<Held>((granted, refused) => {
        const wait: Waiting = { by, key, call, during: this.inCall.getStore(), granted, refused };
        if (this.closesCircle(wait)) throw deadlock(holder.by.name);
        this.waiting.push(wait);
        stop = () => {
          this.waiting = this.waiting.filter(other => other !== wait);
          try { throwIfUserAborted(signal); } catch (error) { refused(error); }
        };
        signal.addEventListener('abort', stop, { once: true });
      });
    } finally { signal.removeEventListener('abort', stop); }
  }

  private give(key: string, held: Held): Held { this.held.set(key, held); return held; }

  private free(key: string, held: Held) {
    if (this.held.get(key) !== held) return;
    this.held.delete(key);
    const next = this.waiting.find(wait => wait.key === key);
    if (!next) return;
    this.waiting = this.waiting.filter(wait => wait !== next);
    next.granted(this.give(key, { by: next.by, call: next.call }));
  }

  /**
   * Whether what this wait is for comes free only after the waiting run, or the call it is part of, has ended. Followed
   * from each wait to whoever has the thing or gets it first, and from them to all they wait for in turn.
   */
  private closesCircle(from: Waiting): boolean {
    const seen = new Set<object>(), open = [from];
    for (const wait of open) {
      const holder = this.held.get(wait.key), place = this.waiting.indexOf(wait);
      const before = (place < 0 ? this.waiting : this.waiting.slice(0, place)).filter(other => other.key === wait.key && !other.call).map(({ by }) => by);
      for (const needed of [...(holder ? [holder.call ? holder : holder.by] : []), ...before]) {
        if (needed === from.by || needed === from.during) return true;
        if (seen.has(needed)) continue;
        seen.add(needed);
        open.push(...this.waiting.filter(other => other.by === needed || other.during === needed));
      }
    }
    return false;
  }
}

const profileKey = (profile: string) => `profile ${profile}`;

/** Of members whose slots start at these offsets (ascending) in every period, how many are visited in time, one after another. */
export function largestFit(offsets: number[], period: number, grace: number): number {
  let free = 0;
  for (const [index, offset] of offsets.entries()) {
    const at = Math.max(free, offset);
    if (at - offset > grace || at + VISIT_MS > period) return index;
    free = at + VISIT_MS;
  }
  return offsets.length;
}

/** Offsets from `start` at which nothing else visits the site in a period; `others` are the visits already planned there. */
export function freeOffsets(start: number, period: number, others: Array<{ due: number; period: number }>): number[] {
  const taken = new Set<number>();
  for (const other of others) {
    for (let at = other.due; at < other.due + period; at += other.period) taken.add(Math.floor((((at - start) % period + period) % period) / VISIT_MS));
  }
  return Array.from({ length: Math.floor(period / VISIT_MS) }, (_, slot) => slot).filter(slot => !taken.has(slot)).map(slot => slot * VISIT_MS);
}

/**
 * Where a round of a group begins: after the longest quiet stretch of its period. Some members may already have had
 * their turn in the current round, so the earliest next run is not always the first of a round.
 */
export function roundOf(dues: number[], period: number): { start: number; offsets: number[]; widestGap: number } {
  const times = [...new Set(dues)].sort((a, b) => a - b);
  const quiet = (index: number) => index ? times[index] - times[index - 1] : times[0] + period - times[times.length - 1];
  const first = times.reduce((best, _, index) => quiet(index) > quiet(best) ? index : best, 0);
  const start = times[first];
  return {
    start, offsets: dues.map(due => ((due - start) % period + period) % period),
    widestGap: Math.max(0, ...times.map((_, index) => index === first ? 0 : quiet(index)))
  };
}
