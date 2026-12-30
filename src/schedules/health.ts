import { createTranslator } from '../i18n.js';
import { changesText, contextOf, differences, epochsOf, inOrder, type Change, type Epoch, type Made } from './context.js';
import { isItems, isPage, type Plan } from './plan.js';
import { dayText, saidOf, type Ending, type Reader } from './said.js';
import { clockIn, farOff, LEAST_RUNS, median, type FarOff, type Point } from './usual.js';

/**
 * How a schedule is doing, by its own history. `new`: too little that may be compared; `thin`: far fewer rows than usual;
 * `slow`: far longer than usual; `failing`: its last runs did not do their work; `stale`: it works and brings nothing new
 * for much longer than it used to; `finished`: its work is done; `paused`: somebody turned it off.
 */
export type HealthState = 'new' | 'steady' | 'thin' | 'slow' | 'failing' | 'stale' | 'finished' | 'paused';
/** What somebody has to look at. The others are news for whoever looks at the schedule. */
export const NEEDS_SOMEBODY: ReadonlySet<HealthState> = new Set(['failing', 'thin', 'stale']);
export type Unit = 'rows' | 'pages' | 'characters';

/** One run as far as its health goes (store.ts reads just that out of the records). */
export interface RunFacts extends Ending, Made { run?: string; rows?: number; pages?: number; characters?: number; durationMs?: number; done?: boolean;
  /** Whether it brought something new. Undefined: nobody can tell. */
  fresh?: boolean }
export interface Evidence {
  /** Runs that did their work and may be compared, and which part of the history they are (context.ts). */
  runs: number; epoch: number;
  /** What the last ones brought, what is usual and how many runs say so. Of `slow` it is milliseconds. */
  unit?: Unit | 'ms'; amount?: number; usual?: number; among?: number;
  /** Of `failing`: how many in a row, the code of the last, and when it last worked. */
  times?: number; code?: string; lastGood?: string;
  /** Of `stale`: when something new was last there, and the longest time without before that. */
  lastNews?: string; longestMs?: number;
}
/** `why` and `whatChanged` are sentences for people. `since`: from which run on; undefined where none has run. */
export interface HealthReport { state: HealthState; since?: string; why: string; evidence: Evidence; changed?: Change[]; whatChanged?: string }

/** Ended for a reason that lies in this computer or in the patience of a site. It mostly passes by itself. */
const PASSES = new Set(['ENGINE_BUSY', 'HOST_STARVED', 'OFFLINE', 'SITE_PACED', 'SITE_DEADLOCK', 'DIED', 'MISSED']);
const passes = ({ status, code }: Ending): boolean => code ? PASSES.has(code) : status === 'interrupted';
/** Ended by hand, by the time somebody gave it, or to be looked at. That says nothing about the schedule. */
const ASKED = new Set(['STOPPED', 'TIME_BOX', 'GATED']);
/** What passes by itself has not passed after this many. */
const PASSED = 3;
/** A run is slow only from so much more on: twice of nothing is nothing. */
const SLOWER_MS = 10_000;
/** Something new came at least so often before anybody can miss it, and it is missed for this many times the longest pause. */
const NEWS = 8, LONGER = 4;
const DAY = 86_400_000;

export const inEnglish = (zone = 'UTC'): Reader => { const { t, locale } = createTranslator('en'); return { t, locale, zone }; };
/** What is said to be "about" so much: 3,400 and not 3,357. */
const about = (value: number, { locale }: Reader): string => new Intl.NumberFormat(locale, value < 100 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 2 }).format(value);
function amountText(value: number, unit: Unit | 'ms', reader: Reader): string {
  if (unit === 'ms') return value < 90_000 ? reader.t('{0} 秒', [about(value / 1000, reader)]) : reader.t('{0} 分钟', [about(value / 60_000, reader)]);
  return reader.t({ rows: '{0} 行', pages: '{0} 页', characters: '{0} 字' }[unit], [about(value, reader)]);
}
const daysText = (ms: number, reader: Reader): string => ms < 2 * DAY ? reader.t('{0} 小时', [about(ms / 3_600_000, reader)]) : reader.t('{0} 天', [about(ms / DAY, reader)]);

/** The runs that ask the same thing as the last one, in the parts that were made the same way. Another list, account or recipe asks something else. */
function sameQuestion<T extends Made>(runs: readonly T[]): Epoch<T>[] {
  // Legacy histories have no method changes. The caller already sorted their records.
  if (!runs.some(run => run.context)) return runs.length ? [{ number: 1, since: runs[0].at, changed: [], runs: [...runs] }] : [];
  const epochs = epochsOf(runs), from = epochs.findLastIndex(({ changed }) => changed.some(({ another }) => another));
  return epochs.slice(Math.max(0, from));
}

/** Rows, pages or characters, whichever says how much this kind of schedule brings. A run without rows where others have some brought none. */
function amountsOf(plan: Plan, runs: readonly RunFacts[]): { unit?: Unit; of: (run: RunFacts) => number | undefined } {
  const unit: Unit | undefined = isItems(plan) ? 'pages' : isPage(plan) ? 'characters' : runs.some(({ rows }) => rows !== undefined) ? 'rows' : undefined;
  return { unit, of: run => unit === 'rows' ? run.rows ?? 0 : unit && run[unit] };
}

/** The runs that did their work, as a series, and what is far off at its end. */
function compare(epochs: Epoch<RunFacts>[], of: (run: RunFacts) => number | undefined, less: boolean, zone: string): { off: FarOff; first: RunFacts; before: RunFacts } | undefined {
  const good = (runs: RunFacts[]) => runs.flatMap(run => { const amount = run.status === 'succeeded' ? of(run) : undefined; return amount === undefined ? [] : [{ run, at: Date.parse(run.at), amount } satisfies Point & { run: RunFacts }]; });
  const own = good(epochs.at(-1)?.runs ?? []), all = good(epochs.flatMap(({ runs }) => runs)), clock = clockIn(zone);
  const found = (points: typeof all) => { const off = farOff(points, less, clock); return off && { off, first: points[off.from].run, before: points[off.from - 1].run }; };
  const alike = found(own);
  if (alike || own.length === all.length) return alike;
  // It fell when the method changed, so there is nothing before it in its own part. The parts before asked the same.
  const across = found(all);
  return across && across.off.from - (all.length - own.length) < LEAST_RUNS ? across : undefined;
}

/** What was different when it began, in the record and in words. */
function changedBetween(before: RunFacts | undefined, after: RunFacts | undefined, reader: Reader): Pick<HealthReport, 'changed' | 'whatChanged'> {
  const changed = before && after ? differences(contextOf(before), contextOf(after)) : [];
  return changed.length ? { changed, whatChanged: changesText(changed, reader) } : {};
}

/** Since when nothing new has come, if that is much longer than it ever took before. */
function withoutNews(good: readonly RunFacts[]): { last: number; longestMs: number } | undefined {
  const known = good.filter(({ fresh }) => fresh !== undefined), news = known.flatMap(({ fresh, at }) => fresh ? [Date.parse(at)] : []);
  if (news.length <= NEWS) return undefined;
  const longestMs = Math.max(...news.slice(1).map((at, i) => at - news[i])), quiet = Date.parse(known.at(-1)!.at) - news.at(-1)!;
  return quiet > longestMs * LONGER && quiet >= 4 * DAY ? { last: good.findLastIndex(({ fresh }) => fresh), longestMs } : undefined;
}

/**
 * How a schedule is doing. The same history gives the same answer; `now` only decides how a date is written. A false alarm
 * is worse than a late one, because nobody looks at the third: how often it is wrong, and how soon it finds a real drop,
 * is measured in tests/schedule_health.test.ts.
 */
export function healthOf(plan: Plan, runs: readonly RunFacts[], now: number, reader: Reader = inEnglish(plan.timezone)): HealthReport {
  const { t } = reader, over = inOrder(runs).filter(({ status }) => ['succeeded', 'failed', 'interrupted'].includes(status)), ended = over.filter(({ code = '' }) => !ASKED.has(code)), ran = over.at(-1);
  const epochs = sameQuestion(ended), comparable = epochs.flatMap(({ runs }) => runs).filter(({ status }) => status === 'succeeded');
  const evidence: Evidence = { runs: comparable.length, epoch: epochs.at(-1)?.number ?? 1 }, last = ended.at(-1);
  const day = (at: string) => dayText(at, now, reader), said = (value: number, unit: Unit | 'ms') => amountText(value, unit, reader);
  const lastGood = ended.findLastIndex(({ status }) => status === 'succeeded'), bad = ended.slice(lastGood + 1);
  // One that runs a single time is off afterwards, whether that went well or not.
  const once = 'once' in plan && plan.once !== undefined;

  if (!plan.enabled && !(once && bad.length)) {
    if (last && (once || last.done || last.code === 'DONE')) return { state: 'finished', since: last.at, evidence, why: t('要做的已经做完了（{0}）。', [day(last.at)]) };
    return { state: 'paused', ...(ran ? { since: ran.at } : {}), evidence, why: ran ? t('已暂停，上次运行是 {0}。', [day(ran.at)]) : t('已暂停，还没有运行过。') };
  }
  const its = bad.findLast(run => !passes(run));
  if (its || bad.length >= PASSED || once && bad.length) {
    const good = ended[lastGood], cause = its ?? last!, why = saidOf(cause, reader) ?? t('没有留下原因。');
    return { state: 'failing', since: bad[0].at, evidence: { ...evidence, times: bad.length, ...(cause.code ? { code: cause.code } : {}), ...(good ? { lastGood: good.at } : {}) }, ...changedBetween(good, bad[0], reader),
      why: bad.length === 1 ? t('{0} 没有做成：{1}', [day(bad[0].at), why]) : good ? t('{0} 起连续 {1} 次没有做成：{2}', [day(bad[0].at), bad.length, why]) : t('从来没有做成过（{0} 起试了 {1} 次）：{2}', [day(bad[0].at), bad.length, why]) };
  }

  const { unit, of } = amountsOf(plan, comparable), thin = unit && compare(epochs, of, true, plan.timezone);
  if (thin) {
    const { off, first, before } = thin;
    return { state: 'thin', since: first.at, evidence: { ...evidence, unit, amount: off.amount, usual: off.usual, among: off.among }, ...changedBetween(before, first, reader),
      why: t('{0} 起明显变少：约 {1}，平时约 {2}。', [day(first.at), said(off.amount, unit), said(off.usual, unit)]) };
  }
  const quiet = withoutNews(comparable);
  if (quiet) {
    const { at } = comparable[quiet.last];
    return { state: 'stale', since: at, evidence: { ...evidence, lastNews: at, longestMs: quiet.longestMs }, ...changedBetween(comparable[quiet.last], comparable[quiet.last + 1], reader),
      why: t('照常运行，但 {0} 以后没有新内容；以前最多隔 {1}。', [day(at), daysText(quiet.longestMs, reader)]) };
  }
  const slow = compare(epochs, ({ durationMs }) => durationMs, false, plan.timezone);
  if (slow && slow.off.amount - slow.off.usual >= SLOWER_MS) {
    const { off, first, before } = slow;
    return { state: 'slow', since: first.at, evidence: { ...evidence, unit: 'ms', amount: off.amount, usual: off.usual, among: off.among }, ...changedBetween(before, first, reader),
      why: t('{0} 起明显变慢：约 {1}，平时约 {2}。', [day(first.at), said(off.amount, 'ms'), said(off.usual, 'ms')]) };
  }
  if (comparable.length < LEAST_RUNS) return { state: 'new', ...(epochs.length && last ? { since: epochs[0].since } : {}), evidence,
    why: !ran ? t('还没有运行过。') : (epochs[0]?.number ?? 1) > 1 ? t('要做的事在 {0} 改过，之后的运行还太少，先不下结论。', [day(epochs[0].since)]) : t('运行次数还太少（不到 {0} 次），先不下结论。', [LEAST_RUNS]) };
  const since = ended[ended.findLastIndex(({ status }) => status !== 'succeeded') + 1]?.at ?? comparable[0].at;
  const amounts = comparable.flatMap(run => of(run) ?? []).slice(-30);
  return { state: 'steady', since, ...(unit && amounts.length ? { evidence: { ...evidence, unit, amount: amounts.at(-1), usual: median(amounts), among: amounts.length }, why: t('和平时一样，约 {0}。', [said(median(amounts), unit)]) } : { evidence, why: t('{0} 起一切如常。', [day(since)]) }) };
}
