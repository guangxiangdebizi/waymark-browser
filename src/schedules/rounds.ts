import { createHash } from 'node:crypto';
import { abortableSleep } from '../core/abortRegistry.js';
import { timerMs } from '../core/deadline.js';
import { WaymarkError } from '../errors.js';
import { onceFree } from './busy.js';
import { choose, delayOf, learn, NEW, published, usualRate, type Candidate, type Choice, type Known, type Rules } from './adaptive.js';
import { PageFailed } from './failure.js';
import type { Place } from './ledger.js';
import type { SitePacer } from './pacing.js';
import { nextSlot, periodMs, ScheduleError, SitePushback, type Capture, type ItemsJob, type ItemsPlan } from './plan.js';
import type { Pace } from './pace.js';
import { profileOf, type Claim, type ScheduleStore } from './store.js';

const DAY = 86_400_000;
export const MAX_AGE_DAYS = 14;
/** One page may take this long, or its share of the round's time where that is more. A round starts none it could not give a good part of that. */
const PAGE_MS = 180_000, LAST_START_MS = 10_000;
/** How often a waiting round looks whether another schedule has left. */
const LOOK_MS = 250;

/** One visit of a round, as its record keeps it: what was chosen, why, and what it found. */
export interface Visit {
  item: string; url: string; at: string;
  /** `first`: never seen before; `maxAge`: left for as long as it may be; `score`: the most to be expected. */
  by: Choice<Candidate>['by']; perDay: number; ageHours: number | null; score: number | null;
  /** Entries no visit had shown before; null on the first visit, which has nothing to compare with. */
  new: number | null; newest?: string; outcome: string;
}
interface Entry extends Candidate { place: Place }

function entriesOf(store: ScheduleStore, job: ItemsJob): Entry[] {
  const known = store.items.known(job.id);
  return job.items.map(item => {
    const place = store.placeOf({ url: item.url, profile: job.profile });
    return { item, known: known.get(item.url) ?? NEW, place, site: place.site };
  });
}

/**
 * The times of a schedule up to a moment, for the promise that no item is left longer than `maxAgeDays`. Once there are
 * enough of them for every item, no more are looked for: nothing asks for them.
 */
function slotsUntil(plan: ItemsPlan, now: number, until: number): number[] {
  const slots: number[] = [], enough = Math.ceil(plan.items.length / plan.visits) + 1;
  for (let at = now; plan.enabled && slots.length < enough && (at = nextSlot(plan, at) ?? Infinity) <= until;) slots.push(at);
  return slots;
}

function rulesOf(store: ScheduleStore, plan: ItemsPlan, now: number): (left: number) => Rules {
  const maxAge = (plan.maxAgeDays ?? MAX_AGE_DAYS) * DAY, slots = slotsUntil(plan, now, now + maxAge);
  return left => ({ maxAge, delay: site => store.items.delayMs(site), visitsBy: time => left + plan.visits * slots.filter(slot => slot <= time).length });
}

/** Whether any visit could find something new, or an item has waited long enough. Asked before a browser is started. */
export function worthARound(store: ScheduleStore, job: ItemsJob, now: number): boolean {
  const entries = entriesOf(store, job);
  return choose(entries, entries, now, rulesOf(store, job, now)(job.visits)) !== undefined;
}

/** The places of a list, to see whether all of them are at rest. */
export const placesOf = (store: ScheduleStore, job: ItemsJob): Place[] => [...new Map(entriesOf(store, job).map(({ place }) => [store.visits.keyOf(place) + place.type, place])).values()];

/** Refuses a list that its visits cannot get through in time. Said when it is saved, not found out weeks later. */
export function assertRounds(store: ScheduleStore, plan: ItemsPlan, pace: Pace, now: number): void {
  const days = plan.maxAgeDays ?? MAX_AGE_DAYS, rounds = slotsUntil({ ...plan, enabled: true }, now, now + days * DAY).length, made = rounds * plan.visits;
  const period = periodMs(plan);
  if (made < plan.items.length) throw new ScheduleError(`${plan.items.length} items need as many visits within maxAgeDays (${days}); this schedule makes ${made}: ${rounds} rounds of ${plan.visits}.`
    + ` Raise visits to ${Math.ceil(plan.items.length / Math.max(1, rounds))}, ${period ? 'shorten the interval' : 'add days'}, or raise maxAgeDays.`);
  const sites = new Map<string, number>();
  for (const { url } of plan.items) { const key = store.visits.keyOf(store.placeOf({ url, profile: plan.profile })); sites.set(key, (sites.get(key) ?? 0) + 1); }
  for (const [key, count] of sites) if (count > pace.perDay * days) throw new ScheduleError(`${count} items are on ${key.split(' via ')[0]}, which gets at most ${pace.perDay} visits a day through one exit.`);
}

/** The text without numbers and spaces: a page whose view counts moved has not changed. */
const printOf = (text: string) => createHash('sha256').update(text.replace(/[\p{N}\s]+/gu, '')).digest('hex').slice(0, 16);

/** `pageMs`: the time one page may take. */
export interface Round { pageMs?: number; store: ScheduleStore; pacer: SitePacer; capture: Capture; now: () => number; signal: AbortSignal; deadline: number; claim: Claim }

/**
 * One round over a list: up to `visits` pages, each the one that promises most when its turn comes. Sites take turns, so
 * the pause after a visit to one is used for another. What is learnt is kept after every page.
 */
export async function visitRound(job: ItemsJob, { store, pacer, capture, now, signal, deadline, claim }: Round) {
  const entries = entriesOf(store, job), rules = rulesOf(store, job, now()), done = new Set<Entry>(), visits: Visit[] = [], profile = profileOf(job);
  const pageMs = Math.max(PAGE_MS, (deadline - now()) / job.visits), keep = <T>(work: () => T) => onceFree(work, () => !signal.aborted);
  let more = false, last: unknown;
  while (visits.length < job.visits && !signal.aborted) {
    // Asked once for each site and not for each page: a list has thousands of these and a handful of those.
    const at = now(), places = new Map<string, number | undefined>(), keyOf = ({ place }: Entry) => `${store.visits.keyOf(place)} ${place.type}`;
    for (const entry of entries) if (!places.has(keyOf(entry))) places.set(keyOf(entry), store.visits.restOf(entry.place, at) ? undefined : pacer.isBusy(entry.place) ? at + LOOK_MS : store.visits.turn(entry.place, at).at);
    const turns = new Map(entries.map(entry => [entry, places.get(keyOf(entry))])), open = entries.filter(entry => !done.has(entry) && turns.get(entry) !== undefined);
    const mine = rules(job.visits - visits.length), usual = usualRate(entries.map(({ known }) => known), 0), free = pacer.isOpen(profile) ? [] : open.filter(entry => turns.get(entry)! <= at);
    const choice = choose(entries, free, at, mine, usual);
    if (!choice) {
      // Whatever is worth a visit is on a site whose turn has not come; without any, the round is over.
      const waiting = open.filter(entry => choose(entries, [entry], at, mine, usual)), next = Math.min(...waiting.map(entry => Math.max(at + LOOK_MS, turns.get(entry)!)));
      if (!waiting.length) break;
      if (next + LAST_START_MS > deadline) { more = true; break; }
      await abortableSleep(Math.min(next - at, 5000), signal).catch(() => undefined);
      continue;
    }
    if (at + LAST_START_MS > deadline) { more = true; break; }
    done.add(choice.candidate);
    const visit = await visitItem(job, choice, { store, pacer, capture, now, signal, deadline, claim, usual, pageMs, keep }).catch(error => {
      // A stop interrupts the round. Only the page's own failure or timeout should move it back in the queue.
      if (signal.aborted) return;
      last = error;
      return failed(choice, now(), error);
    });
    if (!visit) break;
    choice.candidate.known = visit.known;
    await keep(() => store.items.keep(job.id, choice.candidate.item.url, visit.known));
    visits.push(visit.row);
  }
  if (!signal.aborted && visits.length && visits.every(({ outcome }) => outcome !== 'content')) throw last;
  return { visits, more: more || signal.aborted, places: [...new Map([...done].map(({ place }) => [place.site + place.type, place])).values()] };
}

const rowOf = ({ candidate, by, rate, age, score }: Choice<Entry>, at: number, rest: Pick<Visit, 'new' | 'outcome' | 'newest'>): Visit => ({
  item: candidate.item.name, url: candidate.item.url, at: new Date(at).toISOString(), by, perDay: Number(rate.toFixed(3)),
  ageHours: Number.isFinite(age) ? Number((age / 3600_000).toFixed(1)) : null, score: Number.isFinite(score) ? Number(score.toFixed(3)) : null, ...rest
});

function failed(choice: Choice<Entry>, at: number, error: unknown): { row: Visit; known: Known } {
  const outcome = error instanceof SitePushback ? error.reason : error instanceof WaymarkError || error instanceof PageFailed ? error.code : error instanceof ScheduleError ? error.message : 'failed';
  return { row: rowOf(choice, at, { new: null, outcome }), known: { ...choice.candidate.known, tried: at } };
}

async function visitItem(job: ItemsJob, choice: Choice<Entry>, { store, pacer, capture, now, signal, deadline, claim, usual, pageMs = PAGE_MS, keep }: Round & { usual: number; keep: <T>(work: () => T) => Promise<T> }): Promise<{ row: Visit; known: Known }> {
  const { item, place, site, known } = choice.candidate, profile = profileOf(job), leave = pacer.enter(place, now(), profile);
  try {
    const { items: _items, ...plan } = job, limit = AbortSignal.any([signal, AbortSignal.timeout(timerMs(Math.min(pageMs, Math.max(LAST_START_MS, deadline - now()))))]);
    const ended = new Promise<never>((_, reject) => limit.addEventListener('abort', () => reject(new ScheduleError('timeout')), { once: true }));
    ended.catch(() => undefined);
    const sample = await Promise.race([capture({ ...plan, url: item.url, listing: true }, limit, claim.made), ended]), at = now();
    if (!sample.text.trim()) throw new ScheduleError('empty');
    await keep(() => store.visits.accepted(place, profile, at));
    const listing = sample.listing ?? { published: [] }, before = store.items.delay(site);
    const learnt = learn(known, at, { posts: published(listing.published, at), total: listing.total, print: printOf(sample.text) }, before, usual);
    if (learnt.delay) await keep(() => store.items.keepDelay(site, learnt.delay!));
    const newest = learnt.known.posts.at(-1);
    return { known: learnt.known, row: rowOf(choice, at, { new: learnt.fresh ?? null, ...(newest ? { newest: new Date(newest).toISOString() } : {}), outcome: 'content' }) };
  } catch (error) {
    if (error instanceof SitePushback) await keep(() => store.pause(claim, now(), { reason: error.reason, profile }, place));
    throw error;
  } finally { leave(now()); }
}

/** What the delay of a list's sites is taken to be, in days, for the person who wonders why nothing is visited. */
export const delaysOf = (store: ScheduleStore, job: ItemsJob): Record<string, number> => Object.fromEntries([...new Set(entriesOf(store, job).map(({ site }) => site))]
  .map(site => [site, Number((delayOf(store.items.delay(site)) / DAY).toFixed(1))] as const).filter(([, days]) => days >= 0.5));
