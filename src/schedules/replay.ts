import { z } from 'zod';
import { choose, delayOf, learn, NEW, usualRate, type Candidate, type Delay, type Known } from './adaptive.js';

/**
 * Compares ways to choose the next page on recorded or made-up entries, without a network (#136). Every way gets the
 * same visits at the same moments; only which item each goes to differs.
 */
const itemSchema = z.object({ name: z.string().optional(), site: z.string().default('site'), weight: z.number().positive().default(1), posts: z.array(z.union([z.iso.datetime({ offset: true }), z.number()])) });
export const fixtureSchema = z.object({
  /** Made-up items: how many, the range of their entries a day, and the seed they are drawn with. */
  synthetic: z.object({ items: z.int().min(2), rates: z.tuple([z.number().positive(), z.number().positive()]), seed: z.int().default(1) }).optional(),
  /** Recorded items: dates, or days since the start. */
  items: z.array(itemSchema).min(2).optional(),
  start: z.iso.datetime({ offset: true }).default('2026-01-01T00:00:00Z'),
  /** Days before the measured ones, in which visits already learn, and the measured days. */
  warmupDays: z.number().min(0).default(14), days: z.number().min(1).default(14),
  visitsPerDay: z.number().min(0.5).default(48),
  maxAgeDays: z.number().min(1).default(14),
  /** Days until an entry shows on a site, and whether its pages say how many entries there are. */
  delayDays: z.number().min(0).default(0), totals: z.boolean().default(false)
}).refine(fixture => Boolean(fixture.items) !== Boolean(fixture.synthetic), 'Give either items or synthetic.');
export type Fixture = z.infer<typeof fixtureSchema>;

const DAY = 86_400_000, HOUR = 3600_000;
export type Way = 'inTurn' | 'recent' | 'rateAge2';
export interface Outcome {
  way: Way; visits: number;
  /** From publication, or from the moment an entry can be seen where the site shows it later, to the first visit that finds it. */
  meanDelayHours: number; seenWithin24h: number; usefulVisits: number;
  entries: number; unseen: number; longestAgeDays: number;
  /** Visits at a moment when the page said that nothing new could be on it. */
  hopeless: number;
}

/** mulberry32: the same draws everywhere. */
export function draws(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Subject extends Candidate { posts: number[]; known: Known }

function subjects({ items, synthetic, warmupDays, days }: Fixture, start: number): Subject[] {
  const end = start + (warmupDays + days) * DAY;
  if (items) return items.map(({ name, site, weight, posts }, index) => ({ item: { name: name ?? String(index + 1), url: `item:${index}`, weight }, site, known: NEW,
    posts: posts.map(post => typeof post === 'number' ? start + post * DAY : Date.parse(post)).sort((a, b) => a - b) }));
  const { items: count, rates: [low, high], seed } = synthetic!, random = draws(seed);
  return Array.from({ length: count }, (_, index) => {
    const rate = low * (high / low) ** random(), posts: number[] = [];
    // Some weeks of the past are on the page when it is first visited, as they are on a real one.
    for (let at = start - 60 * DAY; (at += -Math.log(1 - random()) / rate * DAY) < end;) posts.push(at);
    return { item: { name: String(index + 1), url: `item:${index}` }, site: 'site', known: NEW, posts };
  });
}

/** The rule of a collector that ran for weeks before this existed: once a day, every 4.5 hours after an entry of the last 3 days. */
function mostOverdue(all: Subject[], now: number): Subject {
  const due = ({ known }: Subject) => known.visited === undefined ? Infinity : (now - known.visited) / (now - (known.posts.at(-1) ?? 0) < 3 * DAY ? 4.5 * HOUR : DAY);
  return all.reduce((a, b) => due(b) > due(a) ? b : a);
}
const longestAgo = (all: Subject[]) => all.reduce((a, b) => (b.known.visited ?? 0) < (a.known.visited ?? 0) ? b : a);

export function replay(input: z.input<typeof fixtureSchema>, ways: Way[] = ['inTurn', 'recent', 'rateAge2']): Outcome[] {
  const fixture = fixtureSchema.parse(input);
  return ways.map(way => play(fixture, way));
}

function play(fixture: Fixture, way: Way): Outcome {
  const start = Date.parse(fixture.start), measured = start + fixture.warmupDays * DAY, end = measured + fixture.days * DAY;
  const step = DAY / fixture.visitsPerDay, hide = fixture.delayDays * DAY, all = subjects(fixture, start), delays = new Map<string, Delay>();
  const found = new Map<Subject, number>(all.map(subject => [subject, 0]));
  const tally = { visits: 0, useful: 0, hopeless: 0, longest: 0, waited: [] as number[] };
  for (let now = start; now < end; now += step) {
    const subject = way === 'inTurn' ? longestAgo(all) : way === 'recent' ? mostOverdue(all, now)
      : choose(all, all, now, { maxAge: fixture.maxAgeDays * DAY, visitsBy: time => Math.floor((time - now) / step) + 1, delay: site => delayOf(delays.get(site)) })?.candidate;
    if (!subject) continue;
    const { known, posts, site } = subject, from = found.get(subject)!;
    let seen = from;
    while (seen < posts.length && posts[seen] + hide <= now) seen++;
    found.set(subject, seen);
    const total = posts.filter(at => at <= now).length;
    if (now >= measured) {
      tally.visits++;
      if (seen > from) tally.useful++;
      // Nothing was counted that was not listed, and nothing published since could have come into view.
      else if (fixture.totals && known.visited !== undefined && known.total === from && now - known.visited < hide) tally.hopeless++;
      if (known.visited !== undefined) tally.longest = Math.max(tally.longest, now - known.visited);
      for (const at of posts.slice(from, seen)) if (at + hide >= measured) tally.waited.push(now - at - hide);
    }
    const listed = posts.slice(Math.max(0, seen - 30), seen);
    const learnt = learn(known, now, { posts: listed.map(at => ({ at, until: at })), ...(fixture.totals ? { total } : {}) }, delays.get(site), usualRate(all.map(other => other.known), delayOf(delays.get(site))));
    subject.known = learnt.known;
    if (learnt.delay) delays.set(site, learnt.delay);
  }
  // An entry nobody saw has waited until the end at least; leaving it out would reward never looking.
  const unseen = all.flatMap(subject => subject.posts.slice(found.get(subject)).filter(at => at + hide >= measured && at + hide < end).map(at => end - at - hide));
  const waits = [...tally.waited, ...unseen], round = (value: number, digits = 2) => Number(value.toFixed(digits));
  return {
    way, visits: tally.visits, meanDelayHours: round(waits.reduce((sum, wait) => sum + wait, 0) / Math.max(1, waits.length) / HOUR), entries: waits.length, unseen: unseen.length,
    seenWithin24h: round(tally.waited.filter(wait => wait <= DAY).length / Math.max(1, waits.length), 3), usefulVisits: round(tally.useful / Math.max(1, tally.visits), 3),
    longestAgeDays: round(tally.longest / DAY), hopeless: tally.hopeless
  };
}
