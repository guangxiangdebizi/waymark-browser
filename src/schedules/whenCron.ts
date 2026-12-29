/** A line of a crontab, as far as a schedule can say the same: one time on some days of the week, or a fixed interval. */
export type Cron = { days: number[]; at: number } | { every: number; /** Minutes after midnight, at which one of the times falls. */ at: number } | { unlike: 'dates' | 'uneven' | 'invalid'; times?: number[] };

const NAMES: Record<string, string[]> = { days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], months: ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] };
const FIELD = /^[\d*/,\-a-z?]+$/i;
export const isCron = (text: string): boolean => { const parts = text.trim().split(/\s+/); return parts.length === 5 && parts.every(part => FIELD.test(part)) && parts.slice(0, 2).every(part => /^[\d*/,-]+$/.test(part)); };

/** The numbers a field stands for: a star, 3, 1-5, 0-30/10, mon-fri, or several with commas between them. */
function numbersOf(field: string, least: number, most: number, names: string[] = []): number[] | undefined {
  const found = new Set<number>(), number = (word: string) => names.includes(word.toLowerCase()) ? names.indexOf(word.toLowerCase()) : /^\d+$/.test(word) ? Number(word) : NaN;
  for (const part of field.split(',')) {
    const [, span, step] = /^([^/]+)(?:\/(\d+))?$/.exec(part) ?? [], [from, to] = (span ?? '').split('-'), all = /^[*?]$/.test(span ?? '');
    const first = all ? least : number(from ?? ''), last = all || step !== undefined && to === undefined ? most : number(to ?? from ?? '');
    if (!(first >= least && last <= most && first <= last) || step === '0') return undefined;
    for (let at = first; at <= last; at += Number(step ?? 1)) found.add(at);
  }
  return [...found].sort((a, b) => a - b);
}

const DAY = 1440;
export function readCron(text: string): Cron {
  const [minute, hour, date, month, weekday] = text.trim().split(/\s+/), minutes = numbersOf(minute, 0, 59), hours = numbersOf(hour, 0, 23), days = numbersOf(weekday, 0, 7, NAMES.days);
  if (!minutes || !hours || !days || !numbersOf(date, 1, 31) || !numbersOf(month, 1, 12, NAMES.months)) return { unlike: 'invalid' };
  if (numbersOf(date, 1, 31)!.length < 31 || numbersOf(month, 1, 12, NAMES.months)!.length < 12) return { unlike: 'dates' };
  // Sunday is 0 there, and 7 as well.
  const week = [...new Set(days.map(day => day || 7))].sort((a, b) => a - b), times = hours.flatMap(at => minutes.map(past => at * 60 + past));
  if (times.length === 1) return { days: week, at: times[0] };
  const every = times[1] - times[0], even = times.every((at, i) => i === 0 || at - times[i - 1] === every) && times[0] + DAY - times.at(-1)! === every;
  return even && week.length === 7 ? { every, at: times[0] } : { unlike: 'uneven', times };
}
