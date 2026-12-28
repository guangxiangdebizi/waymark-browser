import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { Metadata } from './metadata.js';

const anchor = z.iso.datetime().refine(value => Date.parse(value) % 60_000 === 0 &&
  !/\.\d*[1-9]/.test(value), 'Use a UTC minute boundary.');
/** Ten years: a slip of the pen, not a schedule. */
const HOURS = 87_600, DAYS = 3650;
export const cohortSchema = z.string().trim().min(1).max(64);
export const intervalSchema = z.discriminatedUnion('unit', [
  z.strictObject({ unit: z.literal('hours'), every: z.int().min(1).max(HOURS), anchor }),
  z.strictObject({ unit: z.literal('days'), every: z.int().min(1).max(DAYS), anchor })
]);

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
  interval: intervalSchema.optional(),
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
   */
  recipe: z.strictObject({
    id: z.string().min(1).max(80), version: z.string().min(1).max(40),
    inputs: z.record(z.string(), z.unknown()).default({}),
    effects: z.enum(['read', 'draft', 'publish', 'delete', 'pay']),
    grant: z.strictObject({ effect: z.enum(['publish', 'delete', 'pay']), by: z.string().min(1).max(80), at: z.iso.datetime() }).optional()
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
export const planSchema = planFields.superRefine(oneKind);
/** A plan sent to replace the one with this revision. */
export const planEditSchema = planFields.extend({ revision: z.string().length(64) }).superRefine(oneKind);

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
export const isRecipe = <T extends Plan>(plan: T): plan is T & { recipe: NonNullable<Plan['recipe']> } => plan.recipe !== undefined;
export type RecipeJob = Job & { recipe: NonNullable<Plan['recipe']> };
export const PAGE_MINUTES = 3, MODULE_MINUTES = 15;
/** The time of a run where the plan names none. In a round a visit with the gap after it takes about a minute. */
export const minutesOf = (plan: Plan): number => plan.limitMinutes ?? (isPage(plan) ? PAGE_MINUTES : isItems(plan) ? Math.ceil(plan.visits * 1.5) + 5 : MODULE_MINUTES);
export type Sample = { title: string; text: string; url: string; furniture?: string[]; metadata?: Metadata; listing?: { published: string[]; total?: number }; scriptHash?: string };
/** `listing`: also read when the entries on the page were published. */
export type Capture = (plan: PageJob & { listing?: boolean }, signal: AbortSignal) => Promise<Sample>;
export class ScheduleError extends Error {}
/** The site asked for a person or for less: its other schedules must not follow. */
export class SitePushback extends ScheduleError {
  constructor(readonly reason: string) { super(`Schedule stopped: ${reason}.`); }
}

const DAY = 86_400_000;
export function periodMs(plan: Plan) {
  const spec = plan.interval;
  return spec ? spec.every * (spec.unit === 'hours' ? 3600_000 : DAY) : undefined;
}

// Use elapsed UTC time for fixed intervals; never drift with completion time.
function intervalSlot(spec: NonNullable<Plan['interval']>, period: number, after: number) {
  const start = Date.parse(spec.anchor);
  return start + Math.max(0, Math.floor((after - start) / period) + 1) * period;
}

/** The times from `due` on that are over: `latest` is the last of them, and `missed` says how many there were before it and which. */
export interface Advance { latest: number; next: number; missed: number; from?: number; to?: number }
export function advance(plan: Plan, due: number, now: number): Advance {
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

function localClock(zone: string) {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  return (at: number) => {
    const p = Object.fromEntries(format.formatToParts(at).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
}

const noOccurrence = () => new ScheduleError('No valid occurrence for this time zone.');

// Map each local calendar slot back to UTC. Skip nonexistent wall times and
// choose only the first instant when an hour repeats at a DST transition.
function* calendarSlots(plan: Plan, after: number): Generator<number, void> {
  const local = localClock(plan.timezone);
  const [h, m] = plan.time.split(':').map(Number);
  let target = Math.floor(local(after) / DAY) * DAY + (h * 60 + m) * 60_000;
  for (let empty = 0; empty <= 15; empty++, target += DAY) {
    if (!plan.days.includes(new Date(target).getUTCDay() || 7)) continue;
    const candidates = [target - DAY, target, target + DAY]
      .map(t => target + (t - local(t))).filter(t => local(t) === target);
    const first = Math.min(...candidates);
    if (Number.isFinite(first) && first > after) { empty = -1; yield first; }
  }
}

export function nextSlot(plan: Plan, after: number): number {
  if (plan.interval) return intervalSlot(plan.interval, periodMs(plan)!, after);
  for (const slot of calendarSlots(plan, after)) return slot;
  throw noOccurrence();
}
