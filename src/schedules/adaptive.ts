/**
 * Which page of a list to visit next (#136). For items that publish at random times with rate r, the expected waiting of
 * what is out and unseen after a time a is r·a²/2, so the visit that ends the most waiting is the one with the largest
 * r·a². In the long run that gives each item visits in proportion to the square root of its rate. Nothing here opens a
 * page or knows a clock: the scheduler (rounds.ts) and the replay (replay.ts) both ask with their own times.
 */
export interface Item { name: string; url: string; weight?: number }
/** What a visit found. `posts`: when the entries listed on the page were published; `total`: how many the page says there are; `print`: its text without numbers. */
export interface Seen { posts: Published[]; total?: number; print?: string }
/** `until`: the latest moment it can mean. A date without a time leaves the whole day open. */
export interface Published { at: number; until: number }

/** What is known of an item, kept from visit to visit. */
export interface Known {
  visited?: number;
  /** The last visit that found no content, if it came after `visited`. */
  tried?: number;
  posts: number[];
  /** The oldest entry the page listed: before it nothing is known. */
  from?: number;
  /** Where a page gives no times: visits that found it changed, and the days between those visits. */
  changes: number;
  days: number;
  total?: number;
  print?: string;
  /** With a total: spans of time in which entries came that are not listed yet. `left`: how many; not known before the first visit. */
  hidden?: Array<{ from: number; to: number; left?: number }>;
}
/** What a site lets be seen: the youngest entry any visit found, and how much that says. */
export interface Delay { youngest: number; evidence: number }

const DAY = 86_400_000;
/** Rates are taken from this long back: what an account did last year says little about next week. */
const WINDOW = 60 * DAY;
/** Entries remembered of an item. */
const KEPT = 100;
/** The group's rate counts like this many days of watching an item, so that one entry on the first visit does not decide. */
const PRIOR_DAYS = 5;
export const NEW: Readonly<Known> = { posts: [], changes: 0, days: 0 };

/** The delay before an entry shows, in ms. Without one, the youngest entry seen would be younger than this in 99 of 100 cases. */
export const delayOf = (delay: Delay | undefined): number => delay && delay.evidence > 0 ? Math.max(0, delay.youngest - Math.log(100) / delay.evidence * DAY) : 0;

/** Entries and days of watching that speak for an item's rate, as of its last visit. */
function watched(known: Known, delay: number): { count: number; days: number } {
  if (known.visited === undefined) return { count: 0, days: 0 };
  if (!known.posts.length) return { count: known.changes, days: known.days };
  const end = known.visited - delay, start = Math.max(known.from!, end - WINDOW);
  // The oldest entry only says where the list begins.
  return { count: known.posts.filter(at => at > start && at <= end).length, days: Math.max(0, end - start) / DAY };
}

/** Entries a day that an unknown item of this group may be expected to have. */
export function usualRate(all: Known[], delay: number): number {
  const sums = all.map(known => watched(known, delay)).reduce((a, b) => ({ count: a.count + b.count, days: a.days + b.days }), { count: 0, days: 0 });
  return (sums.count + 1) / (sums.days + PRIOR_DAYS);
}

/** Entries a day: the item's own record, smoothed towards the group's (the mean of a Gamma-Poisson posterior). */
export function rateOf(known: Known, usual: number, delay: number): number {
  const { count, days } = watched(known, delay);
  return (usual * PRIOR_DAYS + count) / (PRIOR_DAYS + days);
}

/** For how long entries may have come into view that no visit has seen. Not above zero: a visit cannot find anything new. */
export function ageOf(known: Known, now: number, delay: number): number {
  if (known.visited === undefined) return Infinity;
  // Where the page states a total, what was counted and is not listed is known, and what is listed is all there was.
  return known.hidden ? now - delay - (known.hidden[0]?.from ?? known.visited) : now - known.visited;
}

/** The spans that still hide entries after a visit. Entries come into view in their order, so listed ones end what came before them. */
function hiddenAfter(known: Known, at: number, total: number, posts: number[], delay: number): Known['hidden'] {
  const newest = posts.at(-1)!, rise = known.total === undefined || known.visited === undefined ? undefined : total - known.total;
  const spans = [...(known.hidden ?? []), rise === undefined ? { from: newest, to: at } : { from: known.visited!, to: at, left: rise }];
  const cameInto = ({ from, to }: { from: number; to: number }) => posts.filter(time => time > from && time <= to && !known.posts.includes(time)).length;
  return spans.map(span => span.left === undefined ? span : { ...span, left: span.left - cameInto(span) })
    // An entry that does not show long after its time was deleted, or the page counts something else.
    .filter(({ to, left }) => (left === undefined || left > 0) && to + delay + DAY > at)
    // This visit saw all there was up to the delay ago, so the next entry of a span is younger than that.
    .map(span => ({ ...span, from: Math.max(span.from, Math.min(Math.max(newest, at - delay), span.to)) })).slice(-20);
}

export interface Candidate { item: Item; known: Known; site: string }
export interface Choice<T extends Candidate> { candidate: T; by: 'first' | 'maxAge' | 'score'; rate: number; age: number; score: number }
export interface Rules {
  /** No item is left longer than this. */
  maxAge: number;
  /** How many visits, the next one included, can be made by a time. */
  visitsBy(time: number): number;
  delay(site: string): number;
}

/** When an item has been left for as long as it may be. A page that failed counts as visited, or it would take every visit. */
const deadline = (known: Known, maxAge: number) => Math.max(known.visited ?? 0, known.tried ?? 0) + maxAge;

/** The next item, or none when no visit could find anything new. `all` is the whole list; only `open` may be chosen now. `usual`: the rate of the list, for whoever asks more than once. */
export function choose<T extends Candidate>(all: T[], open: T[], now: number, rules: Rules, usual = open.length ? usualRate(all.map(({ known }) => known), 0) : 0): Choice<T> | undefined {
  if (!open.length) return undefined;
  const describe = (candidate: T, by: Choice<T>['by']): Choice<T> => {
    const delay = rules.delay(candidate.site), rate = rateOf(candidate.known, usual, delay), age = Math.max(0, ageOf(candidate.known, now, delay));
    return { candidate, by, rate, age, score: (candidate.item.weight ?? 1) * rate * (age / DAY) ** 2 };
  };
  const first = open.find(({ known }) => known.visited === undefined && known.tried === undefined);
  const urgent = byDeadline(open, now, rules);
  if (urgent) return describe(urgent, urgent.known.visited === undefined ? 'first' : 'maxAge');
  if (first) return describe(first, 'first');
  let best: Choice<T> | undefined;
  for (const candidate of open) {
    if (ageOf(candidate.known, now, rules.delay(candidate.site)) <= 0) continue;
    const choice = describe(candidate, 'score');
    if (!best || choice.score > best.score) best = choice;
  }
  return best;
}

/** The item with the earliest deadline, once visiting anything else first would make some item miss its own. */
function byDeadline<T extends Candidate>(open: T[], now: number, { maxAge, visitsBy }: Rules): T | undefined {
  const waiting = open.filter(({ known }) => known.visited !== undefined || known.tried !== undefined).sort((a, b) => deadline(a.known, maxAge) - deadline(b.known, maxAge));
  const tight = waiting.some(({ known }, index) => { const by = deadline(known, maxAge); return by <= now || visitsBy(by) <= index + 1; });
  return tight ? waiting[0] : undefined;
}

/** What is known after a visit, how many entries it found that no visit had shown, and what it says about the site's delay. */
export function learn(known: Known, at: number, seen: Seen, before: Delay | undefined, usual: number): { known: Known; fresh?: number; delay?: Delay } {
  const listed = seen.posts.filter(post => post.at <= at), first = known.visited === undefined, days = first ? 0 : (at - known.visited!) / DAY;
  const old = new Set(known.posts), fresh = listed.filter(post => !old.has(post.at) && post.at > (known.from ?? -Infinity));
  const posts = [...new Set([...known.posts, ...listed.map(post => post.at)])].sort((a, b) => a - b).slice(-KEPT);
  const changed = !first && (seen.total !== undefined && known.total !== undefined ? seen.total > known.total : seen.print !== known.print);
  const next: Known = {
    visited: at, posts, ...(posts.length ? { from: Math.max(posts[0], Math.min(known.from ?? Infinity, ...listed.map(post => post.at))) } : {}),
    // Counted only while the page has given no times, which are better.
    changes: known.changes + Number(!posts.length && changed), days: known.days + (posts.length ? 0 : days),
    ...(seen.total !== undefined ? { total: seen.total } : {}), ...(seen.print !== undefined ? { print: seen.print } : {})
  };
  if (seen.total !== undefined && posts.length) next.hidden = hiddenAfter(known, at, seen.total, posts, delayOf(before));
  const count = first ? undefined : posts.length ? fresh.length : Number(changed);
  if (!listed.length) return { known: next, fresh: count };
  const youngest = Math.max(0, at - Math.max(...listed.map(post => post.until))), rate = rateOf(next, usual, delayOf(before));
  // Two visits shortly after each other see the same youngest entry and are one piece of evidence.
  const evidence = rate * (first ? 1 : Math.min(1, rate * days));
  return { known: next, fresh: count, delay: { youngest: Math.min(before?.youngest ?? Infinity, youngest), evidence: (before?.evidence ?? 0) + evidence } };
}

/** Times as pages write them. A date without a time can mean any moment of its day. */
export function published(values: string[], now: number): Published[] {
  const found = new Map<number, Published>();
  for (const value of values) {
    const day = /^\d{4}-\d\d-\d\d$/.test(value), at = Date.parse(value);
    if (Number.isFinite(at) && at <= now && at > 0) found.set(at, { at, until: day ? Math.min(now, at + DAY - 1) : at });
  }
  return [...found.values()];
}
