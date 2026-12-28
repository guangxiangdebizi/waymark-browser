import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { cohortSchema, intervalSchema, pageFields, periodMs, planSchema, ScheduleError, type Job, type PageJob } from './plan.js';
import { metricKeys, type Metadata } from './metadata.js';
import { largestFit, roundOf } from './pacing.js';

export const trackSchema = z.strictObject({
  cohort: cohortSchema, metric: z.enum(metricKeys), take: z.int().min(1)
});
export type Rule = z.infer<typeof trackSchema>;
export const poolSchema = trackSchema.extend({
  interval: intervalSchema,
  timezone: planSchema.shape.timezone,
  script: planSchema.shape.script,
  profile: planSchema.shape.profile,
  members: z.array(pageFields).min(2)
});
export type Pool = z.infer<typeof poolSchema>;
/** `offset`: when in each round the member is due, after the round's start. Older tracks have none: all start together. */
type Member = { id: string; planHash: string; offset?: number };
type Track = Rule & { id: string; start: number; period: number; grace: number; members: Member[]; version: 1 };
type Observation = { run: string; dueAt: string; observedAt: string; recordedAt: string; objectKey: string;
  planHash: string; source: string; features?: { metadata?: Metadata } };
type Pair = { id: string; a: Observation; b: Observation; rate: number };
const iso = (ms: number) => new Date(ms).toISOString();
/** The last moment a date can name. */
const LAST_DATE = 8.64e15;
export const jobHash = (job: Job) => createHash('sha256').update(JSON.stringify(job)).digest('hex');

function growth(a: Observation | undefined, b: Observation | undefined, track: Track): number | string {
  if (!a || !b) return 'missing_slot';
  if (!a.features || !b.features) return 'collection_failed';
  if (a.source !== b.source || a.objectKey !== b.objectKey) return 'source_changed';
  const from = a.features.metadata, to = b.features.metadata;
  if (from?.published !== to?.published) return 'publication_changed';
  const x = from?.[track.metric], y = to?.[track.metric];
  if (x === undefined || y === undefined || !from?.type || to?.type !== from.type) return 'unavailable';
  if (y < x) return 'counter_reset';
  const elapsed = Date.parse(b.observedAt) - Date.parse(a.observedAt);
  if (!(elapsed > 0) || Math.abs(elapsed - track.period) > track.grace) return 'off_cadence';
  return (y - x) / (elapsed / 3600_000);
}

function median(rates: number[]) {
  if (!rates.length) return null;
  rates.sort((a, b) => a - b);
  const middle = Math.floor(rates.length / 2);
  return (rates[middle] + rates[Math.floor((rates.length - 1) / 2)]) / 2;
}

// Membership and ranking rules are pinned before any observation. Each replay
// reads only observations committed by the corresponding, immutable deadline.
export class Tracking {
  constructor(private db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS tracks(id TEXT PRIMARY KEY, definition TEXT NOT NULL)');
  }

  /** `spread`: the caller has already given every member a slot of its own (registerPool). */
  create(rule: Rule, now: number, spread = false) {
    const rows = this.db.prepare("SELECT id,definition,due FROM plans WHERE json_extract(definition,'$.cohort')=? AND due IS NOT NULL ORDER BY id")
      .all(rule.cohort);
    if (rows.length <= rule.take) throw new ScheduleError(`Need more active plans than picks: the group "${rule.cohort}" has ${rows.length}, and take is ${rule.take}.`);
    const jobs = rows.map(r => ({ ...JSON.parse(String(r.definition)), id: String(r.id) } as PageJob));
    const period = periodMs(jobs[0]), grace = Math.min((period ?? 0) / 10, 1_800_000);
    const { start, offsets, widestGap } = roundOf(rows.map(r => Number(r.due)), period ?? 1);
    if (!period || start <= now || jobs.some(job => periodMs(job) !== period) || !spread && widestGap > grace)
      throw new ScheduleError('Use fixed intervals with one shared period and next run.');
    const urls = jobs.map(j => new URL(j.url));
    if (new Set(urls.map(u => u.origin)).size !== 1) throw new ScheduleError('A comparison requires a single origin.');
    const fit = largestFit([...offsets].sort((a, b) => a - b), period, grace);
    if (fit < jobs.length) throw new ScheduleError(`This group has ${jobs.length} plans; at most ${fit} fit. A site gets one visit a minute, ` +
      `and a sample more than ${grace / 60_000} minutes late does not count. "schedules pool" spreads a group over its period.`);
    const track: Track = { ...rule, id: randomUUID(), version: 1, period, start,
      grace, members: jobs.map((job, i) => ({ id: job.id, planHash: jobHash(job), offset: offsets[i] })) };
    this.db.prepare('INSERT INTO tracks VALUES(?,?)').run(track.id, JSON.stringify(track));
    return track;
  }

  list() {
    return this.db.prepare('SELECT definition FROM tracks ORDER BY rowid DESC').all().map(row => {
      const { members, ...rule } = JSON.parse(String(row.definition)) as Track;
      return { ...rule, size: members.length };
    });
  }

  // Samples are keyed by the round they belong to: the time the member was due, less its offset.
  private samples(track: Track, base: number, now: number) {
    const result = new Map<string, Map<number, Observation>>();
    const read = this.db.prepare("SELECT report FROM runs WHERE plan=? AND started BETWEEN ? AND ? AND json_extract(report,'$.trigger')='scheduled'");
    const exists = this.db.prepare('SELECT 1 FROM plans WHERE id=?');
    for (const member of track.members) {
      if (!exists.get(member.id)) throw new ScheduleError('A frozen member was deleted; cannot reconstruct this comparison.');
      const slots = new Map<number, Observation>(), offset = member.offset ?? 0, from = base + offset;
      for (const row of read.all(member.id, from, Math.min(now, from + 2 * track.period + track.grace))) {
        const sample = JSON.parse(String(row.report)) as Observation;
        const due = Date.parse(sample.dueAt), deadline = due + track.grace;
        if (member.planHash !== sample.planHash || !sample.recordedAt || deadline > now ||
          Date.parse(sample.recordedAt) > deadline || Date.parse(sample.observedAt) > deadline) continue;
        slots.set(due - offset, sample);
      }
      result.set(member.id, slots);
    }
    return result;
  }

  result(id: string, round: number, now: number) {
    const row = this.db.prepare('SELECT definition FROM tracks WHERE id=?').get(id);
    if (!row) throw new ScheduleError('Track not found.');
    const track = JSON.parse(String(row.definition)) as Track;
    if (track.start + (round + 2) * track.period > LAST_DATE) throw new ScheduleError(`Round ${round} is too far away to have a date.`);
    const base = track.start + (round - 1) * track.period, signal = base + track.period, target = signal + track.period;
    // The last member's sample closes a round.
    const closing = Math.max(...track.members.map(m => m.offset ?? 0)) + track.grace;
    const info = { track, round, decisionAt: iso(signal + closing), evaluationAt: iso(target + closing) };
    if (now < signal + closing) return { ...info, phase: 'collecting' };
    const samples = this.samples(track, base, now);
    const excluded: { id: string; reason: string }[] = [];
    const pairs: Pair[] = [];
    const seen = new Set<string>();
    for (const [id, slots] of samples) {
      const a = slots.get(base), b = slots.get(signal);
      const rate = growth(a, b, track);
      if (!a || !b || typeof rate === 'string') excluded.push({ id, reason: String(rate) });
      else if (seen.has(b.objectKey)) excluded.push({ id, reason: 'duplicate_final_url' });
      else { seen.add(b.objectKey); pairs.push({ id, a, b, rate }); }
    }
    const counts = { eligible: pairs.length, excluded };
    if (pairs.length <= track.take) return { ...info, ...counts, phase: 'insufficient' };
    if (new Set(pairs.map(p => p.b.features?.metadata?.type)).size > 1) return { ...info, ...counts, phase: 'mixed_types' };
    pairs.sort((a, b) => b.rate - a.rate || a.id.localeCompare(b.id));
    if (pairs[track.take].rate === pairs[track.take - 1].rate) return { ...info, ...counts, phase: 'tied_cutoff' };
    const done = now >= target + closing;
    const group = (items: Pair[]) => {
      const rates: number[] = [];
      const rows = items.map(({ id, a, b, rate }) => {
        const future = done ? samples.get(id)!.get(target) : undefined;
        const outcome = done ? growth(b, future, track) : 'pending';
        if (typeof outcome === 'number') rates.push(outcome);
        return { id, runs: [a.run, b.run, ...(future ? [future.run] : [])], perHour: rate, outcome };
      });
      return { rows, measured: rates.length, total: rows.length, medianPerHour: median(rates) };
    };
    const picks = group(pairs.slice(0, track.take)), controls = group(pairs.slice(track.take));
    const complete = picks.measured === picks.total && controls.measured === controls.total;
    return { ...info, ...counts, phase: !done ? 'selected' : complete ? 'evaluated' : 'incomplete', picks, controls,
      medianGapPerHour: complete ? picks.medianPerHour! - controls.medianPerHour! : null };
  }
}
