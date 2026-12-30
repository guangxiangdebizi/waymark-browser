import { firstAt, LEAST_MINUTES, localClock, nextSlot, type Plan } from './plan.js';
import { isCron, readCron, type Cron } from './whenCron.js';
import { meantSchedule, readFolder, readFollows, speaksOfFiles, type Follows } from './whenPlaces.js';
import { minutesOfDay, plain, readWords, type Day, type Found, type Unit } from './whenWords.js';

/**
 * When a schedule runs, said in one sentence, in Chinese or in English: "every day at 8:30", 工作日九点, "in two hours",
 * "after “Prices” ends", "when an .xlsx arrives in D:\inbox", or a line of a crontab. Every word of it has to mean
 * something here. What is left over, what can be read in two ways and what a plan cannot hold is answered with the reason
 * and two sentences that work, never with a guess. What was understood goes back as a sentence too (sayWhen).
 */
export interface WhenContext {
  /** Of whoever says it, where the sentence names none. */
  zone: string; now: number;
  /** Those it may follow, by name. */
  schedules?: ReadonlyArray<{ id: string; name: string }>;
  /** The folder `~` stands for. */
  home?: string;
}
/** The fields of a plan that say when it runs. It has those of one way, and the zone. */
export type When = Pick<Plan, 'timezone'> & Partial<Pick<Plan, 'time' | 'days' | 'interval' | 'once' | 'after' | 'arrives'>>;
export type ProblemCode = 'EMPTY' | 'NOT_UNDERSTOOD' | 'NO_TIME' | 'NO_DAY' | 'NO_WEEKDAY' | 'ONCE_OR_WEEKLY' | 'WHICH_WEEK' | 'WHICH_DATE' | 'WHICH_HOUR' | 'WHICH_MIDNIGHT' | 'EVERY_OR_GAP' | 'MANY_TIMES' | 'MANY_DAYS' | 'TWO_WAYS'
  | 'TOO_OFTEN' | 'TOO_FAR' | 'BY_MONTH' | 'STARTS_LATER' | 'ENDS' | 'WINDOW' | 'NOW' | 'PAST' | 'NO_SUCH_DATE' | 'NO_SUCH_TIME' | 'OTHER_WEEKDAY' | 'NO_SCHEDULE' | 'SEVERAL_SCHEDULES' | 'ONLY_FAILED' | 'NO_FOLDER' | 'CRON';
/** Why a sentence says no time, or one that cannot be. `message` is for programs and logs; the console has words of its own for each `code`, with what `about` names. */
export interface WhenProblem { code: ProblemCode | RefusalCode; message: string; examples: [string, string]; about?: Record<string, string | number | string[] | number[]> }
/** What only shows when a sentence is understood and somebody looks whether it can be done (planInput.ts). */
export type RefusalCode = 'CIRCLE' | 'IN_TRASH' | 'NO_SUCH_FOLDER' | 'FOLDER_CLOSED';
class Unclear extends Error { constructor(readonly problem: WhenProblem) { super(problem.message); } }

const MINUTE = 60_000, DAY = 86_400_000, EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
const LENGTH: Record<Exclude<Unit, 'months' | 'years'>, number> = { minutes: 1, hours: 60, days: 1440, weeks: 10_080 };
/** Ten years, as the fields of a plan have it. */
const FARTHEST = 3650 * 1440;
const two = (n: number): string => String(n).padStart(2, '0');
/** The days after these. */
const nextOf = (days: number[]): number[] => days.map(day => day % 7 + 1).sort((a, b) => a - b);
const clockOf = (minutes: number): string => `${two(Math.floor(minutes / 60) % 24)}:${two(minutes % 60)}`;
const EN_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** A name in quotes that are not in it. */
function inQuotes(name: string, ...first: string[]): string {
  const [open, close] = [...first, '""', '“”', '「」', '『』', '《》'].find(pair => ![...pair].some(sign => name.includes(sign))) ?? '""';
  return open + name + close;
}
const listed = (names: string[]): string => names.length < 2 ? names.join() : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
/** Sentences to try instead, in the language of the one that was not clear. */
const EN = {
  daily: (time: string) => `every day at ${time}`, weekly: (days: number | number[], time: string) => `every ${listed([days].flat().map(day => EN_DAYS[day - 1]))} at ${time}`, on: (date: string, time: string) => `${date} at ${time}`, tomorrow: (time: string) => `tomorrow at ${time}`,
  every: (n: number, unit: 'minutes' | 'hours' | 'days', from = '') => `every ${n === 1 ? unit.slice(0, -1) : `${n} ${unit}`}${from ? ` from ${from}` : ''}`, soon: 'in 2 hours', after: (name: string, end = false) => `after ${inQuotes(name)}${end ? ' ends' : ''}`, files: (folder: string, pattern = '') => `when a file${pattern ? ` matching ${pattern}` : ''} arrives in ${inQuotes(folder)}`
};
const ZH: typeof EN = {
  daily: time => `每天 ${time}`, weekly: (days, time) => `每${[days].flat().map(day => `周${'一二三四五六日'[day - 1]}`).join('、')} ${time}`, on: (date, time) => `${date} ${time}`, tomorrow: time => `明天 ${time}`,
  every: (n, unit, from = '') => `${from ? `从 ${from} 起` : ''}每 ${n} ${{ minutes: '分钟', hours: '小时', days: '天' }[unit]}`, soon: '2 小时后', after: (name, end = false) => `${inQuotes(name, '“”')}${end ? '结束' : '完成'}后`, files: (folder, pattern = '') => `${inQuotes(folder, '“”')}里有新${pattern ? `的 ${pattern} ` : ''}文件时`
};

const languageOf = (text: string): typeof EN => /\p{Script=Han}/u.test(text) ? ZH : EN;
/** Two sentences that always work. */
export const otherWays = (text: string): [string, string] => [languageOf(text).daily('08:30'), languageOf(text).every(6, 'hours')];

/** One sentence about a time, at one moment in one zone. */
class Sentence {
  private readonly local: (at: number) => number;
  /** What the clock on the wall shows now, and the beginning of its day. */
  private readonly wall: number;
  private readonly today: number;
  private readonly weekday: number;

  /** `elsewhere`: the sentence names another zone than that of its speaker, so its examples have to name it too. */
  constructor(private readonly found: Found, private readonly now: number, private readonly zone: string, private readonly say: typeof EN, private readonly elsewhere = false) {
    this.local = localClock(zone);
    this.wall = this.local(now);
    this.today = Math.floor(this.wall / DAY) * DAY;
    this.weekday = new Date(this.today).getUTCDay() || 7;
  }

  private fail(code: ProblemCode, message: string, [one, other]: [string, string], about?: WhenProblem['about']): never {
    const zone = this.elsewhere ? ` (${this.zone})` : '';
    throw new Unclear({ code, message, examples: [one + zone, other + zone], ...(about ? { about } : {}) });
  }
  private result(more: Partial<When>): When { return { timezone: this.zone, ...more }; }
  private date(wall: number): string { return new Date(wall).toISOString().slice(0, 10); }

  when(): When {
    const { found, say } = this, { every, days, times } = found;
    if (found.beyond) this.beyond(found.beyond);
    if (every?.unit === 'months' || every?.unit === 'years') this.fail('BY_MONTH', `A schedule goes by days of the week or by a fixed interval, and not by the ${every.unit === 'months' ? 'month' : 'year'}.`, [say.weekly(1, '09:00'), say.every(30, 'days', this.start(540))]);
    if (found.gap) this.fail('EVERY_OR_GAP', `For some this means every ${found.gap} days, and for others every ${found.gap + 1}.`, [say.every(found.gap, 'days', this.start(this.clock() ?? 540)), say.every(found.gap + 1, 'days', this.start(this.clock() ?? 540))], { days: found.gap });
    if (found.count && every?.unit !== 'weeks' || times.length > 1) this.manyTimes();
    if (found.rest) this.fail('NOT_UNDERSTOOD', `"${found.rest}" is not understood here.`, [say.daily('08:30'), say.every(6, 'hours')], { rest: found.rest });
    if (found.instant !== undefined) return this.once(found.instant);
    if (found.after) return this.later(found.after);
    if (found.which) return this.onDay(this.dayOfWeek(found.which, days[0]));
    if (found.date && !every && !found.again) return this.onDay(this.dayOfDate(found.date));
    if (days.length && every && every.unit !== 'weeks') this.fail('TWO_WAYS', 'It names days of the week and an interval, and a schedule goes by one of them.', [say.weekly(days[0], '09:00'), every.unit === 'days' && every.n === 1 ? say.daily('09:00') : every.unit === 'hours' || every.unit === 'days' ? say.every(every.n, every.unit) : say.every(LEAST_MINUTES, 'minutes')]);
    if (every?.unit === 'weeks' || found.again) return this.weekly(every?.n ?? 1);
    if (every) return every.unit === 'days' && every.n === 1 ? this.calendar(EVERY_DAY) : this.interval(every.n * LENGTH[every.unit as 'days'], every.unit === 'days');
    return this.alone();
  }

  /** Something is missing: whether it comes round, or when on that day. */
  private alone(): When {
    const { found: { days, times, once }, say } = this, minutes = this.clock();
    if (days.length && this.bareMidnight()) {
      const coming = this.today + (days[0] - this.weekday + 7) % 7 * DAY, [a, b] = coming === this.today ? [coming + DAY, coming + 7 * DAY] : [coming, coming + DAY];
      this.fail('WHICH_MIDNIGHT', 'Midnight is the first minute of a day or the end of it.', [say.on(this.date(a), '00:00'), say.on(this.date(b), '00:00')], { dates: [this.date(a), this.date(b)] });
    }
    if (days.length && minutes === 1440) this.endOf(days, [say.weekly(nextOf(days), '00:00'), say.on(...this.start(minutes, days[0]).split(' ') as [string, string])]);
    if (days.length) this.fail('ONCE_OR_WEEKLY', `It can mean the next ${EN_DAYS[days[0] - 1]} only, or every ${EN_DAYS[days[0] - 1]}.`, [say.weekly(days[0], clockOf(minutes ?? 540)), say.on(...this.start(minutes ?? 540, days[0]).split(' ') as [string, string])], { day: days[0] });
    if (minutes !== undefined) {
      if (once) return this.once(this.at(this.today + (this.today + minutes * MINUTE > this.wall ? 0 : DAY), minutes));
      this.fail('NO_DAY', 'It says at what time, and not whether that is once or every day.', [say.daily(clockOf(minutes)), say.tomorrow(clockOf(minutes))], { time: clockOf(minutes) });
    }
    if (times.length || this.found.part) this.noTime();
    return this.fail('NOT_UNDERSTOOD', 'It says no time.', [say.daily('08:30'), say.every(6, 'hours')]);
  }

  private beyond(what: NonNullable<Found['beyond']>): never {
    const { say } = this;
    if (what === 'now') this.fail('NOW', 'What is to run now is started by hand. A schedule is for later.', [say.soon, say.daily('08:30')]);
    if (what === 'window') this.fail('WINDOW', 'A schedule cannot keep to some hours of the day. It has one time, or an interval around the clock.', [say.every(2, 'hours'), say.daily('09:00')]);
    return this.fail('ENDS', 'A schedule has no last day. Turn it off when it is no longer needed, or let it run once.', [say.daily('08:30'), say.tomorrow('08:30')]);
  }

  private manyTimes(): never {
    const { found: { count, times }, say } = this, [one, other] = times.map(time => minutesOfDay(time, this.found.part)).filter(at => at !== undefined).map(clockOf);
    return this.fail('MANY_TIMES', 'A schedule has one time of day. Make one for each time, or give an interval.', one && other ? [say.daily(one), say.daily(other)] : [say.every(24 / (count && 24 % count === 0 ? count : 2), 'hours'), say.daily('09:00')], count ? { count } : undefined);
  }

  private noTime(): never {
    const { found: { part, days, date, which, every, again }, say } = this, early = ['dawn', 'morning', 'noon', 'am'].includes(part ?? 'am'), day = every || again ? undefined : which ? this.dayOfWeek(which, days[0]) : date && this.dayOfDate(date);
    const name = (time: string) => day !== undefined ? this.on(day, time) : days.length === 1 ? say.weekly(days[0], time) : say.daily(time);
    return this.fail('NO_TIME', 'It does not say at what time.', early ? [name('08:30'), name('09:00')] : [name('18:00'), name('20:30')]);
  }

  /** An example for one day, or for tomorrow where that would be over. */
  private on(day: number, time: string): string { return day + (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) * MINUTE > this.wall ? this.say.on(this.date(day), time) : this.say.tomorrow(time); }
  /** The same for minutes of that day, of which the last is the first of the next. */
  private at24(day: number, minutes = 540): [day: number, time: string] { return [day + Math.floor(minutes / 1440) * DAY, clockOf(minutes)]; }
  private onAt(day: number, minutes?: number): string { const [on, time] = this.at24(day, minutes); return this.say.on(this.date(on), time); }

  /** "midnight" and no more: "Friday night at midnight" says which end of Friday is meant. */
  private bareMidnight(): boolean { return Boolean(this.found.times[0]?.midnight) && !this.found.part; }
  private endOf([day]: number[], examples: [string, string]): never { return this.fail('WHICH_MIDNIGHT', `24:00 on a ${EN_DAYS[day - 1]} is the first minute of the ${EN_DAYS[day % 7]} after it. Say which day you mean.`, examples, { day }); }

  /** Minutes since midnight, 1440 for the end of the day; undefined where no time is named. */
  private clock(): number | undefined {
    const { found: { times: [time], part }, say } = this;
    if (!time) return undefined;
    const minutes = minutesOfDay(time, part), hour = time.hour % 12;
    if (minutes !== undefined) return minutes;
    if (time.hour > 24 || time.minute > 59 || time.hour === 24) this.fail('NO_SUCH_TIME', `There is no ${time.hour}:${two(time.minute)}.`, [say.daily('08:30'), say.daily('20:30')], { time: `${time.hour}:${two(time.minute)}` });
    return this.fail('WHICH_HOUR', `${time.hour}:${two(time.minute)} does not go with "${time.half ?? part}".`, [say.daily(`${two(hour)}:${two(time.minute)}`), say.daily(`${two(hour + 12)}:${two(time.minute)}`)], { time: `${time.hour}:${two(time.minute)}` });
  }
  private needClock(): number { return this.clock() ?? this.noTime(); }

  private weekly(weeks: number): When {
    const { found: { days }, say } = this, minutes = this.clock(), time = clockOf(minutes ?? 540);
    if (!days.length) this.fail('NO_WEEKDAY', 'It does not say on which day of the week.', [say.weekly(1, time), say.weekly(5, time)]);
    if (weeks === 1) return this.calendar(days);
    if (days.length > 1) this.fail('MANY_DAYS', `Every ${weeks} weeks goes with one day of the week. Make a schedule for each day.`, [say.every(weeks * 7, 'days', this.start(minutes ?? 540, days[0])), say.weekly(days[0], time)]);
    if (this.bareMidnight()) this.fail('WHICH_MIDNIGHT', 'Midnight is the first minute of a day or the end of it.', [say.every(weeks * 7, 'days', this.start(0, days[0])), say.every(weeks * 7, 'days', this.start(1440, days[0]))], { days: [days[0], ...nextOf(days)] });
    return this.interval(weeks * LENGTH.weeks, true);
  }

  private calendar(days: number[]): When {
    const { found: { date }, say } = this, minutes = this.needClock(), time = clockOf(minutes), all = days.length === 7;
    if (minutes >= 1440 && !all) this.endOf(days, [say.weekly(days, '23:59'), say.weekly(nextOf(days), '00:00')]);
    if (this.bareMidnight() && !all) this.fail('WHICH_MIDNIGHT', 'Midnight is the first minute of a day or the end of it.', [say.weekly(days, '00:00'), say.weekly(nextOf(days), '00:00')], { days: [days[0], days[0] % 7 + 1] });
    const when = this.result({ time, days });
    if (!date) return when;
    // A beginning says something only where the next time would be before it.
    const from = this.dayOfDate(date), [first] = nextTimes(when as Plan, this.now, 1);
    if (!this.found.from) this.fail('TWO_WAYS', 'It names one date and days that come round, and a schedule goes by one of them.', [all ? say.daily(time) : say.weekly(days[0], time), this.on(from, time)]);
    if (this.local(Date.parse(first)) >= from) return when;
    return this.fail('STARTS_LATER', `A schedule by the clock begins with its next time, which is before ${this.date(from)}.`, [all ? say.every(24, 'hours', `${this.date(from)} ${time}`) : say.weekly(days[0], time), all ? say.daily(time) : say.on(this.date(from), time)], { date: this.date(from) });
  }

  /** `byDay`: it was said in days or weeks, so it begins with the next such time. */
  private interval(length: number, byDay: boolean): When {
    const { say } = this;
    if (!Number.isInteger(length) || length < LEAST_MINUTES) this.fail('TOO_OFTEN', `The shortest interval is ${LEAST_MINUTES} minutes, in whole minutes.`, [say.every(LEAST_MINUTES, 'minutes'), say.every(1, 'hours')], { least: LEAST_MINUTES });
    if (length > FARTHEST) this.fail('TOO_FAR', 'The longest interval is ten years.', [say.every(30, 'days'), say.every(365, 'days')]);
    const unit = byDay && length % 1440 === 0 ? 'days' : length % 60 === 0 ? 'hours' : 'minutes', every = length / { minutes: 1, hours: 60, days: 1440 }[unit], from = this.found.date && this.bareMidnight() ? this.dayOfDate(this.found.date) : undefined;
    if (from !== undefined && from !== this.today) this.fail('WHICH_MIDNIGHT', 'Midnight is the first minute of a day or the end of it.', [say.every(every, unit, `${this.date(from)} 00:00`), say.every(every, unit, `${this.date(from + DAY)} 00:00`)], { dates: [this.date(from), this.date(from + DAY)] });
    return this.result({ interval: { unit, every, anchor: new Date(this.anchor(byDay)).toISOString() } });
  }

  /** From when an interval counts: from the time it names, or from this minute, so that it runs first after one interval. */
  private anchor(byDay: boolean): number {
    const { found: { date, minute, days }, today, wall } = this, minutes = this.clock();
    if (minute !== undefined && minutes === undefined && !date) {
      if (minute > 59) this.fail('NO_SUCH_TIME', `An hour has no minute ${minute}.`, [this.say.every(1, 'hours', '08:15'), this.say.every(1, 'hours')], { time: String(minute) });
      return Math.floor(this.now / MINUTE) * MINUTE + ((minute - new Date(wall).getUTCMinutes() + 60) % 60 || 60) * MINUTE;
    }
    if (minutes === undefined && !date && !days.length) return Math.floor(this.now / MINUTE) * MINUTE;
    const at = minutes ?? this.noTime();
    if (days.length) return this.at(today + ((days[0] - this.weekday + 7) % 7 || (today + at * MINUTE > wall ? 0 : 7)) * DAY, at);
    // Midnight today is the end of today.
    if (date) return this.at(this.dayOfDate(date), this.bareMidnight() ? 1440 : at);
    return this.at(today + (byDay && today + at * MINUTE <= wall ? DAY : 0), at);
  }

  /** "in two hours", 三天后上午九点. */
  private later({ n, unit }: NonNullable<Found['after']>): When {
    const { found: { date, every, days }, say } = this, minutes = this.clock();
    if (date || every || days.length || minutes !== undefined && (unit === 'minutes' || unit === 'hours')) this.fail('TWO_WAYS', 'It says when in two ways, and a schedule goes by one of them.', [say.soon, say.tomorrow(clockOf(minutes ?? 540))]);
    if (!n) this.beyond('now');
    if (unit === 'months' || unit === 'years') this.fail('BY_MONTH', `Say the date instead of a number of ${unit}.`, [say.on(this.date(this.today + 30 * DAY), clockOf(minutes ?? 540)), say.soon]);
    if (unit === 'minutes' || unit === 'hours') return this.once(Math.ceil((this.now + n * LENGTH[unit as 'hours'] * MINUTE) / MINUTE) * MINUTE);
    const day = this.today + n * LENGTH[unit as 'days'] * MINUTE;
    return this.once(minutes === undefined ? Math.ceil((this.now + day - this.today) / MINUTE) * MINUTE : this.at(day, minutes));
  }

  private onDay(day: number): When {
    const { found: { times: [time] }, say } = this;
    if (!time?.midnight || this.found.part) return this.once(this.at(day, this.needClock()));
    if (day !== this.today) this.fail('WHICH_MIDNIGHT', 'Midnight is the first minute of a day or the end of it.', [say.on(this.date(day), '00:00'), say.on(this.date(day + DAY), '00:00')], { dates: [this.date(day), this.date(day + DAY)] });
    return this.once(this.at(day, 1440));
  }

  private once(at: number): When {
    const { say, now } = this, wall = this.local(at), minutes = (wall - Math.floor(wall / DAY) * DAY) / MINUTE, shown = `${this.date(wall)} ${clockOf(minutes)}`;
    if (at <= now) {
      const later = minutes > 0 && minutes < 720 && !this.found.part && Math.floor(wall / DAY) * DAY === this.today && wall + 720 * MINUTE > this.wall;
      this.fail('PAST', `${shown} is over.`, [say.tomorrow(clockOf(minutes)), later ? say.on(this.date(this.today), clockOf(minutes + 720)) : say.daily(clockOf(minutes))], { at: shown });
    }
    if (at - now > FARTHEST * MINUTE) this.fail('TOO_FAR', `${shown} is more than ten years away.`, [say.tomorrow(clockOf(minutes)), say.daily(clockOf(minutes))], { at: shown });
    return this.result({ once: new Date(at).toISOString() });
  }

  /** The moment at which the clock shows this time on this day. */
  private at(day: number, minutes: number): number {
    const found = firstAt(this.local, day + minutes * MINUTE);
    if (found !== undefined) return found;
    const shown = `${this.date(day)} ${clockOf(minutes)}`;
    return this.fail('NO_SUCH_TIME', `There is no ${shown} in ${this.zone}: the clocks are put forward over it.`, [this.say.on(this.date(day), clockOf(minutes < 60 ? minutes + 120 : minutes - 60)), this.say.on(this.date(day), clockOf(minutes + 60))], { time: shown, zone: this.zone });
  }

  private dayOfWeek(which: NonNullable<Found['which']>, day: number): number {
    const { today, weekday } = this, coming = today + (day - weekday + 7) % 7 * DAY, inNextWeek = today + (day - weekday + 7) * DAY, minutes = this.clock();
    if (which === 'this') return today + (day - weekday) * DAY;
    if (which === 'after') return inNextWeek;
    if (which === 'next' && (coming === today ? inNextWeek : coming) !== inNextWeek) this.fail('WHICH_WEEK', `For some that is ${this.date(coming)}, and for others ${this.date(inNextWeek)}.`, [this.onAt(coming, minutes), this.onAt(inNextWeek, minutes)], { dates: [this.date(coming), this.date(inNextWeek)] });
    return which === 'next' ? inNextWeek : coming;
  }

  private dayOfDate(date: NonNullable<Found['date']>): number {
    const { found: { either, days, again }, today } = this, minutes = this.clock();
    if ('plus' in date) return this.sameWeekday(today + date.plus * DAY, days, again);
    const year = new Date(today).getUTCFullYear(), wallOf = (y: number, m: number, d: number) => { const at = Date.UTC(y, m - 1, d); return new Date(at).getUTCMonth() === m - 1 && new Date(at).getUTCDate() === d ? at : undefined; };
    if (either) {
      const [a, b] = either.map((month, i) => this.nextDate({ ...date, month, day: either[1 - i] }, wallOf, year, 540)!);
      this.fail('WHICH_DATE', `${either.join('/')} can be ${this.date(a)} or ${this.date(b)}.`, [this.onAt(a, minutes), this.onAt(b, minutes)], { dates: [this.date(a), this.date(b)] });
    }
    const found = this.nextDate(date, wallOf, year);
    if (found === undefined) this.fail('NO_SUCH_DATE', 'There is no such date.', [this.onAt(today + DAY, minutes), this.onAt(today + 7 * DAY, minutes)], { date: [date.year, date.month, date.day].filter(Boolean).join('-') });
    return this.sameWeekday(found!, days, again);
  }

  /** Without a year it is the next one, and without a month too. */
  private nextDate({ year, month, day }: Day, wallOf: (y: number, m: number, d: number) => number | undefined, now: number, without = 1440): number | undefined {
    if (year !== undefined) return wallOf(year, month!, day);
    const over = (at: number) => at + ((this.clock() ?? without) * MINUTE) <= this.wall;
    if (month !== undefined) return [now, now + 1, now + 2, now + 3, now + 4].map(y => wallOf(y, month, day)).find(at => at !== undefined && !over(at));
    const first = new Date(this.today).getUTCMonth() + 1;
    return [0, 1, 2].map(plus => wallOf(now + Math.floor((first + plus - 1) / 12), (first + plus - 1) % 12 + 1, day)).find(at => at !== undefined && !over(at));
  }

  private sameWeekday(day: number, days: number[], again: boolean): number {
    const is = new Date(day).getUTCDay() || 7, [on, time] = this.at24(day, this.clock());
    if (days.length && !again && !days.includes(is)) this.fail('OTHER_WEEKDAY', `${this.date(day)} is a ${EN_DAYS[is - 1]}, not a ${EN_DAYS[days[0] - 1]}.`, [this.on(on, time), this.say.weekly(on > day ? nextOf([days[0]]) : days[0], time)], { date: this.date(day), day: is });
    return day;
  }

  /** The date and time an example interval counts from: the next such time, on that day of the week if one is named. */
  private start(minutes: number, day?: number): string {
    const ahead = this.today + minutes * MINUTE > this.wall, days = day === undefined ? ahead ? 0 : 1 : (day - this.weekday + 7) % 7 || (ahead ? 0 : 7);
    return `${this.date(this.at24(this.today + days * DAY, minutes)[0])} ${clockOf(minutes)}`;
  }

  /** A line of a crontab. */
  cron(cron: Cron): When {
    const { say } = this, times = 'times' in cron ? cron.times ?? [] : [];
    if ('days' in cron) return this.result({ time: clockOf(cron.at), days: cron.days });
    if ('every' in cron) { const when = this.interval(cron.every, false); return { ...when, interval: { ...when.interval!, anchor: new Date(this.at(this.today, cron.at)).toISOString() } }; }
    const why = { invalid: 'This is no line of a crontab.', dates: 'A schedule goes by days of the week, and not by days of the month.', uneven: 'These times are not the same time apart around the clock, and a schedule has one time of day.' }[cron.unlike];
    return this.fail('CRON', why, times.length > 1 ? [say.daily(clockOf(times[0])), say.daily(clockOf(times[1]))] : [say.daily('08:30'), say.weekly(1, '09:00')], { why: cron.unlike });
  }
}

function understand(text: string, ctx: WhenContext): When {
  const said = text.trim(), say = languageOf(said), { zone, now, schedules = [], home } = ctx, fail: Fail = (code, message, examples, about) => { throw new Unclear({ code, message, examples, ...(about ? { about } : {}) }); };
  if (!said) fail('EMPTY', 'It says nothing.', otherWays(said));
  if (isCron(said)) return new Sentence(readWords(''), now, zone, say).cron(readCron(said));
  const folder = readFolder(said, home), inbox = folder?.folder || `${home ?? '/data'}${home?.includes('\\') ? '\\' : '/'}inbox`, files: [string, string] = [say.files(inbox), say.files(inbox, '*.xlsx')];
  if (folder) return folder.rest ? fail('NOT_UNDERSTOOD', `"${folder.rest}" is not understood here. A folder whose name has spaces needs quotes.`, files, { rest: folder.rest }) : { timezone: zone, arrives: { folder: folder.folder, ...(folder.pattern ? { pattern: folder.pattern } : {}) } };
  const quoted = readFollows(said, schedules, true);
  if (quoted) return following(quoted, ctx, say, fail);
  try { return timeOf(said, ctx, say); }
  catch (error) {
    if (!(error instanceof Unclear)) throw error;
    const follows = readFollows(said, schedules, false), meant = follows ? undefined : meantSchedule(said);
    if (follows) return following(follows, ctx, say, fail);
    if (speaksOfFiles(said)) fail('NO_FOLDER', 'It does not say in which folder. Give its full path.', files);
    if (meant && ['NOT_UNDERSTOOD', 'NO_DAY'].includes(error.problem.code)) return following({ ids: [], name: meant, on: 'success', onlyFailed: false, rest: '' }, ctx, say, fail);
    throw error;
  }
}

/** A zone has several names. That of the speaker stays as it is. */
const sameZone = (zone: string, other: string): boolean => new Intl.DateTimeFormat('en', { timeZone: other }).resolvedOptions().timeZone === zone;
function timeOf(text: string, { zone, now }: WhenContext, say: typeof EN): When {
  const found = readWords(text), elsewhere = found.zone !== undefined && !sameZone(found.zone, zone);
  return new Sentence(found, now, elsewhere ? found.zone! : zone, say, elsewhere).when();
}

type Fail = (code: ProblemCode, message: string, examples: [string, string], about?: WhenProblem['about']) => never;
function following({ ids, name, on, onlyFailed, rest }: Follows, { zone, schedules = [] }: WhenContext, say: typeof EN, fail: Fail): When {
  const like = [...schedules].sort((a, b) => shared(b.name, name) - shared(a.name, name)).map(({ id }) => calledBy(schedules)(id) ?? id);
  if (!ids.length) fail('NO_SCHEDULE', `There is no schedule called "${name}".${like.length ? ` There are ${like.slice(0, 5).map(item => `"${item}"`).join(', ')}.` : ''}`, like.length ? [say.after(like[0]), say.after(like[1] ?? like[0], true)] : [say.daily('08:30'), say.every(6, 'hours')], { name, known: schedules.slice(0, 20).map(item => item.name) });
  if (ids.length > 1) fail('SEVERAL_SCHEDULES', `${ids.length} schedules are called "${name}". Name one by its id.`, [say.after(ids[0]), say.after(ids[1])], { name, ids });
  const it = calledBy(schedules)(ids[0]) ?? ids[0];
  if (onlyFailed) fail('ONLY_FAILED', 'A schedule follows every run of another one, or those that succeeded. It cannot follow only those that failed.', [say.after(it, true), say.after(it)], { name });
  if (rest) fail('NOT_UNDERSTOOD', `"${rest}" is not understood here.`, [say.after(it), say.after(it, true)], { rest });
  return { timezone: zone, after: { schedule: ids[0], on } };
}
/** The name of a schedule, where no other one has it. */
export function calledBy(schedules: NonNullable<WhenContext['schedules']>): (id: string) => string | undefined {
  const taken = new Map<string, number>();
  for (const { name } of schedules) taken.set(plain(name), (taken.get(plain(name)) ?? 0) + 1);
  return id => { const name = schedules.find(item => item.id === id)?.name; return name !== undefined && taken.get(plain(name)) === 1 ? name : undefined; };
}
/** How much two names have in common: pairs of signs. */
const shared = (a: string, b: string): number => { const pairs = (text: string) => new Set([...plain(text)].map((sign, i, all) => sign + (all[i + 1] ?? ''))), mine = pairs(a); return [...pairs(b)].filter(pair => mine.has(pair)).length; };

/** Reads one sentence. Nothing is looked up: whether the folder is there is asked where the plan is saved. */
export function parseWhen(text: string, ctx: WhenContext): { when: When } | { problem: WhenProblem } {
  try { return { when: understand(text, ctx) }; }
  catch (error) { if (error instanceof Unclear) return { problem: error.problem }; throw error; }
}

// ---------------------------------------------------------------------------------------------------- and back
/** Whether the clocks of a zone are changed within a year. */
const changes = (local: (at: number) => number, from: number): boolean => new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(month => { const at = from + month * 30 * DAY; return local(at) - Math.floor(at / 1000) * 1000; })).size > 1;

/** What a plan says about when it runs, as a sentence that parseWhen reads back. For programs; the console has words of its own. */
export function sayWhen({ interval, once, after, arrives, timezone, time, days }: When, nameOf: (id: string) => string | undefined = () => undefined): string {
  const local = localClock(timezone), zone = ` (${timezone})`, shown = (at: string) => new Date(local(Date.parse(at))).toISOString().slice(0, 16).replace('T', ' ');
  if (once !== undefined) return `once on ${shown(once).replace(' ', ' at ')}${zone}`;
  if (after) return `after ${inQuotes(nameOf(after.schedule) ?? after.schedule)} ${after.on === 'end' ? 'ends' : 'succeeds'}`;
  if (arrives) return `when a file${arrives.pattern ? ` matching ${/[\s,;]/.test(arrives.pattern) ? inQuotes(arrives.pattern) : arrives.pattern}` : ''} arrives in ${inQuotes(arrives.folder)}`;
  if (interval) {
    const { every, unit, anchor } = interval, long = unit === 'days' && changes(local, Date.parse(anchor));
    return `every ${every === 1 ? unit === 'days' ? '24 hours' : unit.slice(0, -1) : `${every} ${unit}`}${long ? ' (each of 24 hours)' : ''} from ${shown(anchor)}${zone}`;
  }
  const named = (days ?? EVERY_DAY).map(day => EN_DAYS[day - 1]), list = String(days) === '1,2,3,4,5' ? 'Monday to Friday' : named.length === 7 ? 'every day' : `every ${listed(named)}`;
  return `${list} at ${time}${zone}`;
}

/** Its next times. There are none for what waits for another schedule or for files. */
export function nextTimes(plan: Pick<Plan, 'timezone'> & Partial<Plan>, now: number, count = 3): string[] {
  const times: string[] = [];
  for (let at: number | undefined = now; times.length < count && (at = nextSlot(plan as Plan, at)) !== undefined;) times.push(new Date(at).toISOString());
  return times;
}
