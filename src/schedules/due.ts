import type { Place, Rest, Turn } from './ledger.js';
import { isItems, isPage, periodMs, waits, type ItemsJob, type Job } from './plan.js';
import { placesOf, worthARound } from './rounds.js';
import { MAX_LATE, type ScheduleStore } from './store.js';
import { SitePaced } from './visits.js';
import type { Why } from './why.js';
import { changedSince } from './watched.js';

/** Why a due schedule is not run: `skip` uses its time up and is recorded, `at` is when a site it needs is free again. */
export type Hold = { skip: { message: string; code: string; retryAfterMs?: number; why?: Why } } | { at: number; place: Place };

const HOUR = 3600_000, DAY = 24 * HOUR, WEEK = 7 * DAY;
/** From this many failures in a row on, a schedule is tried less often. */
const FAILING = 3;
/** Failures of this computer, of the site's patience, or of two runs in each other's way; they say nothing about the schedule. */
const NOT_ITS_FAULT = new Set(['ENGINE_BUSY', 'HOST_STARVED', 'BROWSER_RESUMING', 'OFFLINE', 'SITE_PACED', 'SITE_PUSHBACK', 'SITE_DEADLOCK', 'RUN_ACTIVE']);
const iso = (at: number) => new Date(at).toISOString();

/**
 * What stands against running a due schedule now. No browser is needed for the answer, so that it can be asked before
 * one is started (app/due.ts) as well as by the scheduler of a Waymark that stays open. That one looks into a watched
 * folder beforehand (watched.ts) and says in `changed` what it found.
 */
export function holdOf(store: ScheduleStore, job: Job, now: number, changed: typeof changedSince = changedSince): Hold | undefined {
  const failing = failingOf(store, job);
  if (failing && failing.nextTry > now) return { skip: { code: 'FAILING', retryAfterMs: failing.nextTry - now,
    message: `failing. It failed ${failing.times} times in a row, so it is tried less often: next after ${iso(failing.nextTry)}. Running it by hand or saving it starts afresh.` } };
  return isPage(job) ? pageHold(store, job, now) : isItems(job) ? itemsHold(store, job, now) : moduleHold(store, job, now, changed);
}

function paced(place: Place, now: number, cause: Rest | Turn): Hold {
  const { message, code, retryAfterMs, why } = new SitePaced(place, now, 'until' in cause ? cause : { at: cause.at, why: cause.why! });
  return { skip: { message, code, retryAfterMs, why } };
}

function pageHold(store: ScheduleStore, job: Job & { url: string }, now: number): Hold | undefined {
  const place = store.placeOf(job), rest = store.visits.restOf(place, now);
  if (rest) return paced(place, now, rest);
  // A registered comparison has its times already far enough apart; a session with a break in it would miss them.
  const turn = store.visits.turn(place, now, { planned: job.cohort !== undefined });
  if (turn.at - now > MAX_LATE) return paced(place, now, turn);
  return turn.at > now ? { at: turn.at, place } : undefined;
}

/** A round goes on while one of its sites can be visited. */
function itemsHold(store: ScheduleStore, job: ItemsJob, now: number): Hold | undefined {
  if (!worthARound(store, job, now)) return { skip: { code: 'NOTHING_NEW', message: 'nothing_new. No item of the list can show anything new yet, and none has waited for its maxAgeDays.' } };
  const places = placesOf(store, job), rests = restingAll(store, places, now);
  if (rests) return rests;
  const turns = places.filter(place => !store.visits.restOf(place, now)).map(place => ({ place, turn: store.visits.turn(place, now) }));
  const { place, turn } = turns.reduce((a, b) => b.turn.at < a.turn.at ? b : a);
  return turn.at - now > MAX_LATE ? paced(place, now, turn) : turn.at > now ? { at: turn.at, place } : undefined;
}

/** A module picks its sites itself; the ones it went to last time are the best guess at where it goes now. */
function moduleHold(store: ScheduleStore, job: Job, now: number, changed: typeof changedSince): Hold | undefined {
  if (job.watch) {
    const since = store.lastSuccess(job.id);
    if (since !== undefined && !changed(job.watch, since)) return { skip: { code: 'NOTHING_NEW', message: `nothing_new. Nothing under ${job.watch} changed since the last run of ${iso(since)}.` } };
  }
  return restingAll(store, store.lastPlaces(job.id), now);
}

/** Every one of these places rests: until the first of them is free there is nowhere to go. */
function restingAll(store: ScheduleStore, places: Place[], now: number): Hold | undefined {
  const rests = places.map(place => ({ place, rest: store.visits.restOf(place, now) }));
  const resting = rests.filter((item): item is { place: Place; rest: Rest } => item.rest !== undefined);
  if (!resting.length || resting.length < rests.length) return undefined;
  const first = resting.reduce((a, b) => b.rest.until < a.rest.until ? b : a);
  return paced(first.place, now, first.rest);
}

/**
 * Three failures in a row, and the time to the next try doubles with each further one, up to a week. A member of a
 * comparison keeps its times, or the comparison would lose its slots, and what runs once has no other time. What waits
 * for another schedule or for files has no time between two runs that could double: an hour stands for it.
 */
export function failingOf(store: ScheduleStore, job: Job): { times: number; nextTry: number } | undefined {
  if (job.cohort !== undefined || job.once !== undefined) return undefined;
  const { times, last } = store.failures(job, NOT_ITS_FAULT);
  if (times < FAILING) return undefined;
  const byClock = !waits(job), usual = periodMs(job) ?? (byClock ? DAY : HOUR), wait = Math.max(usual, Math.min(WEEK, usual * 2 ** (times - FAILING + 1)));
  // A daily time moves by an hour when the clocks change.
  return { times, nextTry: last + wait - (job.interval || !byClock ? 0 : HOUR) };
}
