import { abortableSleep, throwIfUserAborted } from '../core/abortRegistry.js';
import type { RunContext } from './context.js';
import type { Limit, Place, Refusal, Rest, VisitLedger } from './ledger.js';
import { SiteDeadlock, type SitePacer, type Visitor } from './pacing.js';
import { ScheduleError, SitePushback } from './plan.js';
import type { Why } from './why.js';

/** What a run's visits need of the scheduler and its store. */
export interface VisitRules {
  pacer: SitePacer;
  ledger: VisitLedger;
  now: () => number;
  signal: AbortSignal;
  /** What the run is called where another run hears that it is in the way. */
  name?: string;
  /** A run somebody started by hand comes without the gap and in spite of a rest or a limit, to see how the site is now. */
  manual: boolean;
  /** What visits are paced by: a site through one exit. */
  placeOf(url: string, profile: string): Place;
  /** Rests the site, or this type of its pages, for every schedule; answers until when. */
  pause(place: Place, refusal: Refusal): Rest;
  /** Where the run notes what it is made with. */
  made?: RunContext;
}

const LIMITS: Record<Limit, string> = {
  gap: 'was visited a moment ago', break: 'has had a long session', hour: 'has had its visits for an hour', day: 'has had its visits for a day',
  exit_hour: 'is reached through an exit that has had its visits for an hour', exit_day: 'is reached through an exit that has had its visits for a day'
};
const iso = (at: number) => new Date(at).toISOString();
/** The pages a rest is about, for people. */
export const restingPages = ({ origin }: Place, { whole, type }: Pick<Rest, 'whole' | 'type'>) => whole ? origin : `${new URL(origin).protocol}//${type}`;

/** The site has had enough for now, by its own answer or by the limits. A module cannot tell error classes apart, so it goes by `code`. */
export class SitePaced extends ScheduleError {
  readonly code = 'SITE_PACED';
  readonly origin: string;
  readonly until: string;
  readonly retryAfterMs: number;
  readonly why: Why;
  constructor(place: Place, now: number, cause: Rest | { at: number; why: Limit }) {
    const until = 'until' in cause ? cause.until : cause.at;
    super('until' in cause ? `site_cooldown. ${restingPages(place, cause)} answered "${cause.reason}"; visits resume after ${iso(until)}.`
      : `site_paced. ${place.site} ${LIMITS[cause.why]}; visits resume after ${iso(until)}.`);
    this.why = 'until' in cause ? { code: 'SITE_RESTS', values: { pages: restingPages(place, cause), until: iso(until) } }
      : { code: cause.why === 'gap' || cause.why === 'break' ? 'SITE_JUST_VISITED' : 'SITE_FULL', values: { site: place.site, until: iso(until) } };
    this.origin = place.origin;
    this.until = iso(until);
    this.retryAfterMs = Math.max(0, until - now);
  }
}

/** The answer that ended the visit to a site, as a module sees it. */
export class ModulePushback extends SitePushback {
  readonly code = 'SITE_PUSHBACK';
  readonly until: string;
  readonly retryAfterMs: number;
  constructor(readonly origin: string, reason: string, pages: string, until: number, now: number) {
    super(reason);
    this.until = iso(until);
    this.retryAfterMs = Math.max(0, until - now);
    this.message = `${origin} answered "${reason}". This and other schedules stay away from ${pages} until ${this.until}.`;
    this.why = { code: 'SITE_REFUSED', values: { reason, pages, until: this.until } };
  }
}

/** `leave`: once the turn has come. */
interface Stay { profile: string; turn: Promise<(now?: number) => void>; next: number; leave?: (now?: number) => void }

/**
 * The sites one run goes to by itself. Like the visit of a page plan, its stay on a site lasts until the run ends: nobody
 * else comes there meanwhile, the gap follows, and an answer that asks for a person or for less rests the site for all.
 * Its own pages on a site follow each other with the short pauses the caller asks for; each counts as a visit.
 */
export class RunVisits implements Visitor {
  private readonly stays = new Map<string, Stay>();
  /** What refused this run: a manual run ignores older rests, but not these. */
  private readonly refusals: Array<{ at: Place; rest: Rest }> = [];

  /** Pages this run was let onto, and where they were. */
  pages = 0;
  private readonly been = new Map<string, Place>();

  /** What the run is made with (context.ts): whoever learns some of it writes it here at once, so that it is known of a run that fails too. */
  readonly made: RunContext;

  constructor(private readonly rules: VisitRules) { this.made = rules.made ?? {}; }

  get name(): string | undefined { return this.rules.name; }
  /** Somebody has started the run by hand. */
  get manual(): boolean { return this.rules.manual; }

  /** Enough of them to tell whether everywhere it goes is resting (due.ts). */
  places(): Place[] { return [...this.been.values()].slice(0, 50); }

  /** Waits until the run may ask the site for this address. */
  async enter(url: string, profile: string, pauseMs = 0): Promise<void> {
    const { pacer, ledger, now, signal, manual } = this.rules;
    throwIfUserAborted(signal);
    if (!/^https?:/i.test(url) || !URL.canParse(url)) return; // about:blank, or an address the browser refuses itself
    const place = this.rules.placeOf(url, profile), site = ledger.keyOf(place);
    const check = () => {
      // An account goes on where the run's visitors without sign-ins were turned away (ledger.ts).
      const own = this.refusals.find(({ at, rest }) => ledger.keyOf(at) === site && (at.account || !place.account) && (rest.whole || rest.type === place.type))?.rest;
      const rest = own ?? (manual ? undefined : ledger.restOf(place, now()));
      if (rest) throw new SitePaced(place, now(), rest);
      if (manual) return;
      const { at, why } = ledger.turn(place, now(), { within: true });
      if (why && at > now()) throw new SitePaced(place, now(), { at, why });
    };
    check();
    let stay = this.stays.get(site);
    if (!stay) {
      const mine: Stay = stay = { profile, turn: pacer.take(place, now, signal, this, !manual), next: 0 };
      this.stays.set(site, mine);
      // A turn that never came is no stay: the end of the run must not free the site for somebody else's visitor.
      mine.turn.then(leave => { mine.leave = leave; }, error => {
        this.stays.delete(site);
        // Where it wanted to go belongs to where it goes: next time it does not start while somebody is there (moduleLane.ts).
        if (error instanceof SiteDeadlock) this.was(site, place);
      });
    }
    await stay.turn;
    const at = Math.max(now(), stay.next);
    stay.next = at + pauseMs;
    if (at > now()) await abortableSleep(at - now(), signal);
    check(); // another page of this run may have been refused meanwhile
    this.pages++;
    this.was(site, place);
  }

  /** With an account and without one are two ways to the same pages: one of them can rest while the other goes on. */
  private was(site: string, place: Place) { this.been.set(`${site} ${place.type} ${place.account ? 'account' : 'guest'}`, place); }

  /** Opens pages in a profile while no other schedule has one open there. */
  async alone<T>(profile: string, work: () => Promise<T>): Promise<T> { return await this.rules.pacer.alone(profile, this.rules.signal, work, this); }

  /** The site asked for a person or for less. Always throws. */
  refused(url: string, profile: string, reason: string): never {
    const place = this.rules.placeOf(url, profile), rest = this.rules.pause(place, { reason, profile });
    this.refusals.push({ at: place, rest });
    throw new ModulePushback(place.origin, reason, restingPages(place, rest), rest.until, this.rules.now());
  }

  /** The run is through with what this profile was on: it leaves through another exit now, or is not needed any more. */
  done(profile: string): void {
    for (const [site, { profile: of, leave }] of [...this.stays]) if (of === profile && leave) { this.stays.delete(site); leave(this.rules.now()); }
  }

  /** The run is over. */
  async leave(): Promise<void> {
    const stays = [...this.stays.values()];
    this.stays.clear();
    // Sites it is on are left, which starts their gap. A turn still to come is given up by `forget`, so nobody waits for it here.
    // A failed ledger write must not skip the other sites' gaps or strand any pending turns.
    const errors: unknown[] = [];
    for (const { leave } of stays) {
      try { leave?.(this.rules.now()); } catch (error) { errors.push(error); }
    }
    this.rules.pacer.forget(this);
    if (errors.length) throw errors[0];
  }
}
