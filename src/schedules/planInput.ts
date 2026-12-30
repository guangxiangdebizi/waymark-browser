import { homedir } from 'node:os';
import { z } from 'zod';
import { assertAccess } from '../core/auth/access.js';
import { takeStock } from './folderWatch.js';
import type { Look } from './folderLook.js';
import { OCCASIONS, planEditSchema, planSchema, ScheduleRefused, type Plan } from './plan.js';
import { personLooks } from './starter.js';
import { revision, type ScheduleStore } from './store.js';
import { calledBy, nextTimes, otherWays, parseWhen, sayWhen, type When, type WhenContext, type WhenProblem } from './when.js';

/** The fields of a plan that say when it runs. */
const WHEN = ['time', 'days', ...OCCASIONS] as const;
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7], MINUTE = 60_000;
type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const sentence = z.string().max(1000);
const previewSchema = z.strictObject({ text: sentence, timezone: planSchema.shape.timezone.optional(), id: z.string().max(80).optional() });

/** How a plan was understood, and its next times by the clock, as if it were on. There are none for what waits for another schedule or for files. */
export interface Told { said: string; next: string[] }

/** For the agent that has named it. */
export const strangeText = (share: string): string => `${share} is on another computer, where the system signs in with the person's account. A person allows this place once, in Waymark under Schedules. Until then nothing looks there and the schedule is off.`;

/** Plans as people and programs send them: when they run may be said in a sentence, and what means nothing for a plan may be left out. */
export class PlanInput {
  /** `zone`: of the person for whom this Waymark works. */
  constructor(private readonly store: ScheduleStore, private readonly now: () => number, private readonly zone: () => string, private readonly home = homedir()) {}

  private context(zone?: unknown): WhenContext { return { zone: typeof zone === 'string' && zone ? zone : this.zone(), now: this.now(), schedules: this.store.names(), home: this.home }; }

  told(plan: When): Told { return { said: sayWhen(plan, calledBy(this.store.names())), next: nextTimes(plan, this.now()) }; }

  /**
   * The whole plan, and the revision it replaces. `when` takes the place of all other fields about the time. Without a
   * name it is about nothing but the time of a schedule there is, and the rest of that stays.
   */
  read(body: unknown, id?: string): { plan: Plan; revision?: string } {
    const old = id ? this.store.get(id) : undefined;
    if (!isFields(body)) return planSchema.parse(body) as never;
    const { when, ...sent } = body;
    const fields: Fields = old && when !== undefined && sent.name === undefined ? { ...old, revision: revision(old), ...sent } : { ...sent, ...(old ? {} : { enabled: sent.enabled ?? true }) };
    fields.timezone ??= old?.timezone ?? this.zone();
    if (when !== undefined) {
      for (const field of WHEN) delete fields[field];
      Object.assign(fields, this.understood(sentence.parse(when), fields.timezone));
    } else if (WHEN.every(field => fields[field] === undefined)) throw new ScheduleRefused('It does not say when it runs. Give when, a sentence such as "every day at 8:30", "in two hours" or "after \\"Prices\\"", or give time and days.', 'NO_WHEN');
    const { revision: expected, ...plan } = (old ? planEditSchema : planSchema).parse(this.filled(fields, old)) as Plan & { revision?: string };
    return { plan, ...(expected ? { revision: expected } : {}) };
  }

  private understood(text: string, zone: unknown): When {
    const read = parseWhen(text, this.context(zone));
    if ('when' in read) return read.when;
    const { code, message, examples, about } = read.problem;
    throw new ScheduleRefused(`${message} Try: ${examples[0]}; or: ${examples[1]}.`, code, about, examples);
  }

  /** A time of day beside an interval, and the beginning of an interval that has none. The other schedule may be named. */
  private filled(fields: Fields, old?: Plan): Fields {
    const { interval, after } = fields, free = OCCASIONS.some(way => fields[way] !== undefined);
    const begun = isFields(interval) && interval.anchor === undefined, same = begun && old?.interval?.unit === interval.unit && old?.interval?.every === interval.every;
    return { ...fields, ...(free ? { time: fields.time ?? '00:00', days: fields.days ?? EVERY_DAY } : {}),
      ...(begun ? { interval: { ...interval, anchor: same ? old!.interval!.anchor : new Date(Math.floor(this.now() / MINUTE) * MINUTE).toISOString() } } : {}),
      ...(isFields(after) && typeof after.schedule === 'string' ? { after: { ...after, schedule: this.idOf(after.schedule) } } : {}) };
  }

  private idOf(said: string): string {
    const all = this.store.names(), ids = all.filter(({ name }) => name === said.trim()).map(({ id }) => id);
    if (all.some(({ id }) => id === said) || !ids.length) return said;
    if (ids.length > 1) throw new ScheduleRefused(`${ids.length} schedules are called "${said}". Name one by its id: ${ids.join(', ')}.`, 'SEVERAL_SCHEDULES', { name: said, ids });
    return ids[0];
  }

  /** The place on another computer that only an agent has named. Nothing is looked for there before a person has said yes to it. */
  strange(plan: Pick<Plan, 'arrives' | 'watch'>): string | undefined { return personLooks() ? undefined : this.store.shares.strange(plan); }

  /** What is in the folder that this plan watches from now on. Undefined where that stays as it is, or may not be looked at. Which files come is the business of whoever has this whole computer. */
  async stock(plan: Pick<Plan, 'arrives'>, old?: Plan): Promise<Look | undefined> {
    if (!plan.arrives) return undefined;
    assertAccess({ scope: 'admin', global: true });
    return JSON.stringify(plan.arrives) === JSON.stringify(old?.arrives) || this.strange(plan) ? undefined : await takeStock(plan.arrives);
  }

  /** What a sentence would mean for a schedule, before it is one. `there`: how many files are in the folder now for which no run would be. */
  async preview(body: unknown): Promise<{ when: When; there?: number; waits?: string } & Told | { problem: WhenProblem }> {
    const { text, timezone, id } = previewSchema.parse(body), read = parseWhen(text, this.context(timezone));
    if ('problem' in read) return read;
    const { when } = read;
    try {
      if (when.after) this.store.assertCanFollow({ ...when, name: id ? this.store.get(id).name : '' }, id);
      const stock = await this.stock(when), strange = this.strange(when);
      return { when, ...this.told(when), ...(stock ? { there: stock.files?.length ?? 0 } : {}), ...(strange ? { waits: strangeText(strange) } : {}) };
    } catch (error) {
      if (error instanceof ScheduleRefused) return { problem: { code: error.code as WhenProblem['code'], message: error.message, examples: otherWays(text), about: error.about as WhenProblem['about'] } };
      throw error;
    }
  }
}
