import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { Metadata } from './metadata.js';
import { isPattern } from './patterns.js';
import type { Why } from './why.js';

const anchor = z.iso.datetime().refine(value => Date.parse(value) % 60_000 === 0 &&
  !/\.\d*[1-9]/.test(value), 'Use a UTC minute boundary.');
/** Ten years: a slip of the pen, not a schedule. */
const HOURS = 87_600, DAYS = 3650, MINUTES = 60 * HOURS;
/** What runs more often than this is better a program that stays open: starting is then most of the work. */
export const LEAST_MINUTES = 5;
export const cohortSchema = z.string().trim().min(1).max(64);
export const intervalSchema = z.discriminatedUnion('unit', [
  z.strictObject({ unit: z.literal('hours'), every: z.int().min(1).max(HOURS), anchor }),
  z.strictObject({ unit: z.literal('days'), every: z.int().min(1).max(DAYS), anchor })
]);
/** A plan of its own may come round within the hour. The members of a comparison may not: a site gets one visit a minute, and a sample may be late by a tenth of the interval. */
const planInterval = z.discriminatedUnion('unit', [...intervalSchema.options, z.strictObject({ unit: z.literal('minutes'), every: z.int().min(LEAST_MINUTES).max(MINUTES), anchor })]);

const pageUrl = z.string().trim().max(2048).refine(value => {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && !value.includes('#');
  } catch { return false; }
});

/** A page to visit, as a member of a pool names it. */
export const pageFields = z.strictObject({ name: z.string().trim().min(1).max(80), url: pageUrl });

const planFields = z.strictObject({
  name: pageFields.shape.name,
  enabled: z.boolean(),
  interval: planInterval.optional(),
  /** Once, at this time. After its run the plan is off, and some days later in the trash (finished.ts). */
  once: anchor.optional(),
  /** When a run of another schedule has ended: one that succeeded, or any (chain.ts). */
  after: z.strictObject({ schedule: z.string().trim().min(1).max(80), on: z.enum(['success', 'end']).default('success') }).optional(),
  /** When files have come into a folder, or have changed there (arrivals.ts). */
  arrives: z.strictObject({ folder: z.string().trim().min(1).max(1024).refine(isAbsolute, 'Give the full path of the folder.'),
    pattern: z.string().trim().min(1).max(200).refine(isPattern, 'A pattern is a file name with * and ? in it, such as *.xlsx; several have commas between them, and **/ in front looks into the folders below as well.').optional() }).optional(),
  cohort: cohortSchema.optional(),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timezone: z.string().min(1).max(70).refine(zone => {
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
  }),
  days: z.array(z.int().min(1).max(7)).min(1).max(7).refine(v => new Set(v).size === v.length),
  /** The page to read. A plan has this or `module`. */
  url: pageUrl.optional(),
  /** The id of a workflow whose trusted code module to run instead (docs/plugins.md). It decides itself which sites and profiles it uses. */
  module: z.string().trim().min(1).max(128).refine(id => !/[\\/]|\.(?:json|mjs)$/i.test(id), 'Name a workflow by its id, not by a file.').optional(),
  /** Pages to go back to again and again. Each round visits the ones most likely to have something new (adaptive.ts). */
  items: z.array(pageFields.extend({ weight: z.number().min(0.01).max(100).optional() })).min(2)
    .refine(items => new Set(items.map(({ url }) => url)).size === items.length, 'The list names one address twice.').optional(),
  /** How many of them a round visits. The pace of the sites (pacing.ts) says how fast that goes, and limitMinutes for how long. */
  visits: z.int().min(1).optional(),
  /** No item is left longer than this. */
  maxAgeDays: z.int().min(1).max(DAYS).optional(),
  /** How long a run may take. No ceiling: whoever writes the plan knows the work (#220). */
  limitMinutes: z.int().min(1).optional(),
  /** A file or folder a module reads. While nothing in it is newer than the last successful run, there is nothing to do. */
  watch: z.string().trim().min(1).max(1024).refine(isAbsolute, 'Give the full path of a file or folder.').optional(),
  script: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  /**
   * A recipe to run (#94): its id and the version the plan was made for, the inputs, the highest effect it has, and the
   * grant a person gave this schedule for an effect above draft. A run takes no more than the grant allows.
   * `covers` (#476): `content`, what the person had before them, or `any`, whatever is put in. A grant that says nothing
   * was given before anybody was asked, and is of the second kind. `seen` and `filled` are written by Waymark alone: the
   * content the person saw, and who has changed it since, if that was no person.
   */
  recipe: z.strictObject({
    id: z.string().min(1).max(80), version: z.string().min(1).max(40),
    inputs: z.record(z.string(), z.unknown()).default({}),
    effects: z.enum(['read', 'draft', 'publish', 'delete', 'pay']),
    grant: z.strictObject({ effect: z.enum(['publish', 'delete', 'pay']), by: z.string().min(1).max(80), at: z.iso.datetime(), covers: z.enum(['content', 'any']).optional(),
      seen: z.strictObject({ inputs: z.record(z.string(), z.unknown()), profile: z.string(), files: z.record(z.string(), z.tuple([z.number(), z.number()]).nullable()) }).optional() }).optional(),
    filled: z.strictObject({ by: z.string().max(80).optional(), at: z.iso.datetime() }).optional()
  }).optional(),
  /** The account to run in. Left out: default. Stored only when given, so older plans keep their revision and history. */
  profile: z.string().trim().min(1).max(32).optional(),
  instruction: z.string().trim().min(1).max(2000).optional()
});

/** What each kind of plan may have beside its times: a page, a module, or a list of pages. */
const KINDS = {
  url: { has: ['script', 'profile', 'cohort', 'instruction', 'limitMinutes'], owner: 'a url' },
  module: { has: ['limitMinutes', 'watch'], owner: 'a module' },
  items: { has: ['script', 'profile', 'visits', 'maxAgeDays', 'limitMinutes'], owner: 'a list of items' },
  recipe: { has: ['profile', 'limitMinutes'], owner: 'a recipe' }
} as const;
type Kind = keyof typeof KINDS;
function oneKind(plan: z.infer<typeof planFields>, ctx: z.RefinementCtx) {
  const refuse = (field: string, message: string) => ctx.addIssue({ code: 'custom', path: [field], message });
  const kinds = (Object.keys(KINDS) as Kind[]).filter(kind => plan[kind] !== undefined);
  if (kinds.length !== 1) return refuse(kinds[1] ?? 'url', 'A schedule names one thing: a url to read, a module to run, items to go back to, or a recipe.');
  const [kind] = kinds, may: readonly string[] = KINDS[kind].has;
  for (const field of new Set(Object.values(KINDS).flatMap(({ has }) => has))) {
    if (plan[field] === undefined || may.includes(field)) continue;
    const owners = Object.values(KINDS).filter(({ has }) => (has as readonly string[]).includes(field)).map(({ owner }) => owner);
    refuse(field, `It belongs to ${owners.join(' or ')}.` + (kind === 'module' && field !== 'visits' && field !== 'maxAgeDays' ? ' A module decides this itself.' : ''));
  }
  if (kind === 'items' && plan.visits === undefined) refuse('visits', 'Say how many of the items one round visits.');
}
/** The ways to say when, beside a time of day and days of the week. A plan has one of them at most. */
export const OCCASIONS = ['interval', 'once', 'after', 'arrives'] as const;
function oneOccasion(plan: z.infer<typeof planFields>, ctx: z.RefinementCtx) {
  const refuse = (field: string, message: string) => ctx.addIssue({ code: 'custom', path: [field], message });
  const said = OCCASIONS.filter(way => plan[way] !== undefined);
  if (said.length > 1) refuse(said[1], `A schedule runs by one of these, and this one has both ${said[0]} and ${said[1]}.`);
  const byClock = said.every(way => way === 'interval');
  if (plan.cohort !== undefined && (!byClock || plan.interval?.unit === 'minutes')) refuse('cohort', 'The members of a comparison share fixed times: a time of day, or an interval of hours or days.');
  if (plan.items !== undefined && !byClock) refuse('items', 'A list is gone through round after round, so it needs times that come again: a time of day, or an interval.');
}
export const planSchema = planFields.superRefine(oneKind).superRefine(oneOccasion);
/** A plan sent to replace the one with this revision. */
export const planEditSchema = planFields.extend({ revision: z.string().length(64) }).superRefine(oneKind).superRefine(oneOccasion);

export type Plan = z.infer<typeof planFields>;
export type Job = Plan & { id: string };
export type PagePlan = Plan & { url: string };
export type PageJob = Job & { url: string };
export type ModuleJob = Job & { module: string };
export type ItemsPlan = Plan & { items: NonNullable<Plan['items']>; visits: number };
export type ItemsJob = ItemsPlan & { id: string };
export const isItems = <T extends Plan>(plan: T): plan is T & ItemsPlan => plan.items !== undefined;
export const isPage = <T extends Plan>(plan: T): plan is T & { url: string } => plan.url !== undefined;
export const isModule = <T extends Plan>(plan: T): plan is T & { module: string } => plan.module !== undefined;
/** Something else than a clock sets it off, so it has no next time. */
export const waits = ({ after, arrives }: Pick<Plan, 'after' | 'arrives'>): boolean => after !== undefined || arrives !== undefined;
export const isRecipe = <T extends Plan>(plan: T): plan is T & { recipe: NonNullable<Plan['recipe']> } => plan.recipe !== undefined;
export type RecipePlan = Plan & { recipe: NonNullable<Plan['recipe']> };
export type RecipeJob = Job & { recipe: NonNullable<Plan['recipe']> };
export type Grant = NonNullable<RecipePlan['recipe']['grant']>;
export const PAGE_MINUTES = 3, MODULE_MINUTES = 15;
/** The time of a run where the plan names none. In a round a visit with the gap after it takes about a minute. */
export const minutesOf = (plan: Plan): number => plan.limitMinutes ?? (isPage(plan) ? PAGE_MINUTES : isItems(plan) ? Math.ceil(plan.visits * 1.5) + 5 : MODULE_MINUTES);
export type Sample = { title: string; text: string; url: string; furniture?: string[]; metadata?: Metadata; listing?: { published: string[]; total?: number }; scriptHash?: string };
/** `listing`: also read when the entries on the page were published. `made`: the reader notes there with what it read, as soon as it knows (context.ts). */
export type Capture = (plan: PageJob & { listing?: boolean }, signal: AbortSignal, made?: { browser?: string; script?: { name: string; sha256?: string } }) => Promise<Sample>;
export class ScheduleError extends Error {}
/** One that a form can say in words of its own: `code`, and what `about` names. `examples`: sentences that work, for one about when a schedule runs. */
export class ScheduleRefused extends ScheduleError {
  constructor(message: string, readonly code: string, readonly about: Record<string, unknown> = {}, readonly examples?: readonly string[]) { super(message); }
  /** Beside the message, for whoever answers a form or a program. */
  get told() { return { code: this.code, ...(this.examples ? { examples: this.examples } : {}), about: this.about }; }
}
/** The site asked for a person or for less: its other schedules must not follow. */
export class SitePushback extends ScheduleError {
  why: Why;
  constructor(readonly reason: string) { super(`Schedule stopped: ${reason}.`); this.why = { code: 'SITE_REFUSED', values: { reason } }; }
}
/** A run that Waymark itself ends, with why as data: its message is not taken apart to say it to a person. */
export class RunEnded extends ScheduleError {
  constructor(message: string, readonly why: Why) { super(message); }
}

const DAY = 86_400_000;
const UNIT = { minutes: 60_000, hours: 3600_000, days: DAY };
export function periodMs(plan: Pick<Plan, 'interval'>) {
  const spec = plan.interval;
  return spec ? spec.every * UNIT[spec.unit] : undefined;
}

// Use elapsed UTC time for fixed intervals; never drift with completion time.
function intervalSlot(spec: NonNullable<Plan['interval']>, period: number, after: number) {
  const start = Date.parse(spec.anchor);
  return start + Math.max(0, Math.floor((after - start) / period) + 1) * period;
}

/** The times from `due` on that are over: `latest` is the last of them, and `missed` says how many there were before it and which. */
export interface Advance { latest: number; /** Left out where there is none. */ next?: number; missed: number; from?: number; to?: number }
export function advance(plan: Plan, due: number, now: number): Advance {
  // The only time stays what it was, though the run may have been put off for a site that rested.
  if (plan.once !== undefined) return { latest: Date.parse(plan.once), missed: 0 };
  if (waits(plan)) return { latest: due, missed: 0 };
  const period = periodMs(plan);
  if (period) {
    const missed = Math.floor((now - due) / period), latest = due + missed * period;
    return { latest, next: latest + period, missed, ...(missed ? { from: due, to: latest - period } : {}) };
  }
  // The gaps between calendar times are irregular (weekdays, a change of the clocks), so these are gone through one by one.
  let latest = due, missed = 0, to: number | undefined;
  for (const slot of calendarSlots(plan, due)) {
    if (slot > now) return { latest, next: slot, missed, ...(missed ? { from: due, to } : {}) };
    to = latest;
    latest = slot;
    missed++;
  }
  throw noOccurrence();
}

/** By zone: making one takes longer than all that is asked of it for a schedule. */
const CLOCKS = new Map<string, Intl.DateTimeFormat>();
/** Reads the clock on the wall of a zone, as if that were UTC. */
export function localClock(zone: string): (at: number) => number {
  const format = CLOCKS.get(zone) ?? new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  CLOCKS.set(zone, format);
  return (at: number) => {
    const p = Object.fromEntries(format.formatToParts(at).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
}

const noOccurrence = () => new ScheduleError('No valid occurrence for this time zone.');

/** The first moment at which that clock shows this. Undefined: it never does, because the hour is left out when the clocks change. */
export function firstAt(local: (at: number) => number, wall: number): number | undefined {
  const found = [wall - DAY, wall, wall + DAY].map(t => wall + (t - local(t))).filter(t => local(t) === wall);
  return found.length ? Math.min(...found) : undefined;
}

// Map each local calendar slot back to UTC. Skip nonexistent wall times and
// choose only the first instant when an hour repeats at a DST transition.
function* calendarSlots(plan: Plan, after: number): Generator<number, void> {
  const local = localClock(plan.timezone);
  const [h, m] = plan.time.split(':').map(Number);
  let target = Math.floor(local(after) / DAY) * DAY + (h * 60 + m) * 60_000;
  for (let empty = 0; empty <= 15; empty++, target += DAY) {
    if (!plan.days.includes(new Date(target).getUTCDay() || 7)) continue;
    const first = firstAt(local, target);
    if (first !== undefined && first > after) { empty = -1; yield first; }
  }
}

/** The next time after this moment. Undefined: its only time is over, or no clock sets it off. */
export function nextSlot(plan: Plan, after: number): number | undefined {
  if (plan.once !== undefined) return Date.parse(plan.once) > after ? Date.parse(plan.once) : undefined;
  if (waits(plan)) return undefined;
  if (plan.interval) return intervalSlot(plan.interval, periodMs(plan)!, after);
  for (const slot of calendarSlots(plan, after)) return slot;
  throw noOccurrence();
}
