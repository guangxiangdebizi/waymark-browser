/**
 * What is usual for a series of runs, and whether the end of it is far from that. Pure numbers: a run is a moment and an
 * amount, rows or milliseconds.
 *
 * The test is the modified z-score of Iglewicz and Hoaglin (1993), by median and MAD, with their limit of 3.5. By itself it
 * cries wolf on real series, so there is more to it. What each part is worth is measured in tests/schedule_health.test.ts.
 * - An amount is far off only at half of the usual or less, or at twice or more. In a series without any spread one row
 *   less would be an outlier.
 * - A run is held against those of its own weekday, and where there are several a day against those of its hour. A weekday
 *   that has not been seen yet, the first Sunday, says nothing.
 * - Chance moves a count by about its root, whatever the few runs before it look like: nothing where 3 are usual is no news.
 * - What has been that low before and came back by itself belongs to the series. The more often it was and the longer it
 *   lasted, the longer it has to last now; and the less is known, the more runs have to say the same.
 * - A level that has lasted for a while is the usual one.
 */
export interface Point { at: number; amount: number }
export interface FarOff {
  /** The first of the runs at the end that are far off: its place in the series, and how many they are. */
  from: number; runs: number;
  /** The middle of these runs, and what is usual for their time. */
  amount: number; usual: number;
  /** So many runs say what is usual. */
  among: number;
}

/** Fewer comparable runs say nothing. */
export const LEAST_RUNS = 5;
/** What is usual is said by the last runs of a series and the last of one weekday. Older ones belong to another time. */
const WINDOW = 30, OF_A_KIND = 6;
const CUTOFF = 3.5, HALF = 0.5;
/** It is reported once it would happen by itself less often than this. */
const CHANCE = 0.001;
/** What is assumed of a series that was never far off: how often that begins, and how often it goes on for one more run. */
const BEGINS = 0.04, GOES_ON = 0.3;
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** So many runs on another level, for more than a week, are no exception any more. */
export const NEW_USUAL = 15;
const NEW_USUAL_MS = 8 * DAY;

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}
/**
 * How many times the usual spread a value is away from the middle, by median and MAD. `chance`: the least spread there is,
 * because a few values that happen to be alike prove no series without any; it counts like five of them.
 */
export function modifiedZ(value: number, among: readonly number[], chance = 0): number {
  const middle = median(among), mad = median(among.map(item => Math.abs(item - middle)));
  const spread = Math.sqrt((chance ? LEAST_RUNS * (0.6745 * chance) ** 2 + among.length * mad ** 2 : mad ** 2) / (chance ? LEAST_RUNS + among.length : 1));
  return value === middle ? 0 : spread ? 0.6745 * (value - middle) / spread : Math.sign(value - middle) * Infinity;
}
const amounts = (runs: readonly Point[]): number[] => runs.map(({ amount }) => amount);
/** The time between two runs, as it mostly is. */
export const usualGap = (points: ReadonlyArray<Pick<Point, 'at'>>): number => points.length > 1 ? median(points.slice(1).map(({ at }, i) => at - points[i].at)) : 0;
/** How far an amount is from another, measured by what chance alone does to a count. */
const apart = (amount: number, of: number): number => (amount - of) / Math.sqrt(Math.max(of, 1));

/** Where a moment stands in the week of the people who read it. */
export type Clock = (at: number) => { day: number; hour: number; date: number };
/** Asking for the time in a zone is most of the work here, and the same runs are looked at again and again. */
const CLOCKS = new Map<string, Clock>(), QUARTER = 900_000, KEPT = 20_000;
export function clockIn(zone: string): Clock {
  const there = CLOCKS.get(zone);
  if (there) return there;
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }), known = new Map<number, ReturnType<Clock>>();
  const clock: Clock = at => {
    // No zone is off by less than a quarter of an hour.
    const quarter = Math.floor(at / QUARTER), before = known.get(quarter);
    if (before) return before;
    const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)])), date = Date.UTC(part.year, part.month - 1, part.day) / DAY;
    if (known.size >= KEPT) known.clear();
    known.set(quarter, { day: (date + 4) % 7, hour: part.hour, date });
    return known.get(quarter)!;
  };
  CLOCKS.set(zone, clock);
  return clock;
}

/** `apart` and `low`: how far it was from what was usual then, and whether that was half of all runs before it. */
type Placed = Point & ReturnType<Clock> & { index: number; apart?: number; low?: boolean };
type Judged = Placed & { of?: number };
const byTime = (a: Placed, b: Placed) => a.at - b.at;

/** The runs one may be held against, the closest kind last: with several a day those of about its hour on other days, and those of its weekday. */
function kinds(run: Placed, others: readonly Placed[], gap: number): Placed[][] {
  const several = gap < 0.8 * DAY, alike = several ? others.filter(({ hour, date }) => date !== run.date && [0, 1, 23].includes(Math.abs(hour - run.hour))) : others;
  return [...several ? [[...alike]] : [], ...gap < 6.5 * DAY ? [alike.filter(({ day }) => day === run.day)] : []];
}
/** What was usual for the time of a run, as far as could be known then. Undefined: none was at such a time before. */
function usualFor(run: Placed, before: readonly Placed[], all: number, gap: number, less: boolean): number | undefined {
  const said: number[] = [];
  for (const kind of kinds(run, before, gap)) {
    if (!kind.length) return undefined;
    const last = amounts(kind.slice(-OF_A_KIND));
    // A few of them prove no usual level, but none of them was further off than this.
    said.push(last.length >= LEAST_RUNS ? median(last) : less ? Math.min(all, ...last) : Math.max(all, ...last));
  }
  return !said.length ? all : less ? Math.min(...said) : Math.max(...said);
}
/** The same with hindsight: by the runs around it, before and after. */
function usualAround(run: Placed, all: readonly Placed[], gap: number): number {
  const others = all.filter(other => other !== run), kind = kinds(run, others, gap).reverse().find(({ length }) => length >= 3);
  return median(amounts((kind ?? others).sort((a, b) => Math.abs(a.index - run.index) - Math.abs(b.index - run.index)).slice(0, kind ? OF_A_KIND : WINDOW)));
}

/** How likely such a time is, by what was seen before: how often one began, and how often it went on for one more run. */
function happens(before: readonly boolean[], runs: number): number {
  const off = before.filter(Boolean).length, times = before.filter((one, i) => one && !before[i - 1]).length;
  return (times + BEGINS) / (before.length - off + 1) * ((off - times + GOES_ON) / (off + 1)) ** (runs - 1);
}

/** In an intermittent series an empty run is not necessarily an unusually small non-empty one.
 * Keep those two questions separate. With a uniform prior on the chance of an empty run, the
 * posterior predictive probability of k empty runs is the product below, including uncertainty
 * about the rate. Count every observed zero, even where that weekday was normally quiet. */
function emptyStreak(before: readonly Point[], count: number): number {
  const zeros = before.filter(row => row.amount === 0).length;
  if (!zeros) return 0;
  let probability = 1;
  for (let n = 0; n < count; n++) probability *= (zeros + 1 + n) / (before.length + 2 + n);
  return probability;
}

/**
 * Whether the last runs are far below (`less`) or far above the usual. The points are those that may be compared, the
 * oldest first. Undefined: they are not, or there is too little to tell by.
 */
export function farOff(points: readonly Point[], less: boolean, clock: Clock): FarOff | undefined {
  const gap = usualGap(points), far = (amount: number, of: number) => less ? of > 0 && amount <= of * HALF : amount >= of / HALF;
  /** The runs that say what is usual; those at the end that are far off; and among these the ones that say neither. */
  const usual: Placed[] = [], end: Judged[] = [], quiet: Placed[] = [];
  const ended = () => [...end.splice(0), ...quiet.splice(0)].sort(byTime);
  for (const [index, point] of points.entries()) {
    const run: Placed = { ...point, ...clock(point.at), index };
    if (usual.length < LEAST_RUNS) { usual.push(run); continue; }
    const all = median(amounts(usual.slice(-WINDOW))), of = usualFor(run, usual, all, gap, less), most = Math.max(0, ...end.map(({ of }) => of ?? 0));
    run.apart = apart(run.amount, of ?? all); run.low = far(run.amount, all);
    // An hour of the night in which nothing is usual says nothing about a day in which there was nothing.
    if (of !== undefined && of * 4 <= most && run.amount <= most * HALF) { quiet.push(run); continue; }
    if (!far(run.amount, of ?? all)) { usual.push(...ended(), run); continue; }
    // One that comes right after another, because somebody pressed the button, cannot have found much.
    if (less && run.at - points[index - 1].at < gap / 2) continue;
    end.push({ ...run, of });
    if (end.length >= NEW_USUAL && run.at - end[0].at >= NEW_USUAL_MS) usual.splice(0, usual.length, ...ended().map(({ at, amount, day, hour, date, index }) => ({ at, amount, day, hour, date, index })));
  }
  const judged = end.filter((run): run is Placed & { of: number } => run.of !== undefined);
  if (!judged.length) return undefined;
  // Four weeks of it at least, so that a weekend is known for one.
  const last = usual.slice(-Math.max(WINDOW * 2, Math.min(WINDOW * 8, Math.round(28 * DAY / gap)))), now = median(judged.map(({ amount, of }) => apart(amount, of)));
  if (less && judged.every(run => run.amount === 0) && emptyStreak(last, judged.length) > CHANCE) return undefined;
  const before = last.map(run => { const of = usualAround(run, last, gap), by = apart(run.amount, of); return { apart: run.apart ?? by, off: run.low !== false && far(run.amount, of) && Math.abs(by) >= Math.abs(now) / 2 }; });
  // Several runs that far off together are less likely than one. `apart` is measured in what chance does, so that is 1.
  if (Math.abs(modifiedZ(now, before.slice(-WINDOW).map(({ apart }) => apart), 1)) * Math.sqrt(judged.length) < CUTOFF) return undefined;
  // A fixed-size catalogue is different from a count that varies from run to run. A loss of nine
  // tenths (#422) breaks that invariant immediately. Keep the weekday, cadence and count-noise checks.
  const fixedLoss = less && last.every(point => point.amount === last[0].amount)
    && judged.every(point => point.amount <= point.of / 10);
  if (!fixedLoss && happens(before.map(({ off }) => off), end.length) > CHANCE) return undefined;
  return { from: end[0].index, runs: end.length, amount: median(amounts(end)), usual: median(judged.map(({ of }) => of)), among: Math.min(usual.length, WINDOW) };
}
