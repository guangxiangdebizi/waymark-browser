import type { PageVisit, VisitWatch } from '../browser/network/EgressHealthLedger.js';
import type { CadencePlan, ReadOutcomeKind } from '../core/readTypes.js';
import { WaymarkError } from '../errors.js';
import type { Place } from './ledger.js';
import type { SitePacer } from './pacing.js';
import type { ScheduleStore } from './store.js';
import { SitePaced } from './visits.js';

const REFUSALS = new Set([403, 429]);
const PUSHBACK: ReadonlySet<ReadOutcomeKind> = new Set(['challenge', 'login_wall']);
/** Other sites named to an agent whose site rests. */
const OFFERED = 5;
const iso = (at: number) => new Date(at).toISOString();
/** A service of this computer has no exit to protect. A schedule that reads one is held to its pace all the same. */
const LOCAL = 'loopback';

/** Tells the ledger what the browser did, for schedules and agents alike, and tells agents what the ledger says. */
export class VisitWatcher implements VisitWatch {
  constructor(private readonly store: ScheduleStore, private readonly pacer: SitePacer, private readonly enforce: 'advise' | 'refuse' = 'advise', private readonly now = Date.now) {}

  private counts(place: Place) { return place.exit !== LOCAL || this.pacer.isBusy(place); }

  visited({ profile, url, exit, at, ended, httpStatus, retryAfterMs }: PageVisit) {
    this.quietly(() => {
      const { visits } = this.store, place = visits.place(url, exit, profile);
      if (!this.counts(place)) return;
      visits.add(place, profile, at, ended, httpStatus);
      // 503 is an outage, unless the site says when to come back: then it asks for less like a 429 does.
      if (httpStatus !== undefined && (REFUSALS.has(httpStatus) || httpStatus === 503 && retryAfterMs)) visits.refused(place, { reason: `HTTP ${httpStatus}`, profile, retryAfterMs }, ended);
    });
  }

  found(profile: string, url: string, exit: string, outcome: ReadOutcomeKind) {
    this.quietly(() => {
      const { visits } = this.store, place = visits.place(url, exit, profile);
      if (!this.counts(place)) return;
      if (PUSHBACK.has(outcome)) visits.refused(place, { reason: outcome, profile }, this.now());
      else if (outcome === 'content' && !((visits.lastStatus(place, profile) ?? 200) >= 400)) visits.accepted(place, profile, this.now());
    });
  }

  allow(profile: string, url: string, exit: string) {
    if (this.enforce !== 'refuse') return;
    const { visits } = this.store, place = visits.place(url, exit, profile), now = this.now();
    // What a schedule opens has been let in already.
    if (place.exit === LOCAL || this.pacer.isBusy(place)) return;
    const rest = visits.restOf(place, now), turn = visits.turn(place, now, { within: true });
    if (!rest && !(turn.why && turn.at > now)) return;
    const { message, origin, until, retryAfterMs } = new SitePaced(place, now, rest ?? { at: turn.at, why: turn.why! });
    throw new WaymarkError('SITE_PACED', `${message} The page was not opened. Go on with another site, or come back then (browser.cadence.enforce is "refuse").`, { origin, until, retryAfterMs });
  }

  paced(profile: string, url: string, exit: string, plan: CadencePlan): CadencePlan {
    const { visits } = this.store, now = this.now(), place = visits.place(url, exit, profile);
    if (place.exit === LOCAL) return plan;
    // An agent's own gap is the plan's; the gap between schedules is longer than reading one page after another needs.
    const rest = visits.restOf(place, now), turn = visits.turn(place, now, { within: true });
    const until = Math.max(rest?.until ?? 0, turn.why ? turn.at : 0), held = until > now + plan.nextDelayMs;
    if (!held && plan.phase !== 'rest' && plan.phase !== 'away') return plan;
    const others = nextSites(this.store, this.pacer, visits.recent(profile, now).filter(({ site }) => site !== place.site), now).slice(0, OFFERED);
    return {
      ...plan, ...(held ? { nextDelayMs: until - now, resting: rest && rest.until >= until ? `${rest.whole ? place.site : rest.type}: ${rest.reason}` : `${place.site}: ${turn.why} limit` } : {}),
      ...(others.length ? { otherSites: others.map(({ site, readyAt }) => ({ site, readyAt: iso(readyAt) })) } : {})
    };
  }

  /** Counting visits must never cost one: a store that cannot be written leaves the page as it is. */
  private quietly(work: () => void) { try { work(); } catch (error) { console.warn(`Could not note a visit: ${error instanceof Error ? error.message : String(error)}`); } }
}

/** Which of these sites may be visited next, and when: the soonest first, and of those ready now the one left longest ago, as `places` has them. */
export function nextSites(store: ScheduleStore, pacer: SitePacer, places: Place[], now: number) {
  const { visits } = store;
  return places.map(place => {
    const rest = visits.restOf(place, now), turn = visits.turn(place, now);
    const readyAt = Math.max(rest?.until ?? 0, turn.why ? turn.at : 0, now);
    const why = readyAt > now ? rest && rest.until >= readyAt ? rest.reason : turn.why : pacer.isBusy(place) ? 'visited now' : undefined;
    return { site: place.site, place, readyAt, why };
  }).sort((a, b) => a.readyAt - b.readyAt);
}
