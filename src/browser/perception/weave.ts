/**
 * Puts the parts of a list together that were seen one after the other while it scrolled (#269). Two looks overlap, and what
 * is in both is one thing, however often its text stands elsewhere in the list. So a thing is known by its text and its
 * place, never by its text alone; its element says nothing, since a list gives its elements to other rows.
 *
 * Places are kept as they are in the content, from its top. They stay the same from one look to the next, unless
 * something above grew: then everything below moved by as much.
 */
export interface Unit<T> {
  /** What it says. Two units with other keys are two things, or one that has changed. */
  key: string;
  x: number; y: number;
  /** Where it was on the screen. What keeps to an edge (`stuck`) can only have moved up there, and down in the content. */
  top: number;
  stuck?: boolean;
  data: T;
}
interface Entry<T> { unit: Unit<T>; seen: number }

/** Two places nearer than this are one: browsers give parts of pixels. */
const NEAR = 2;
/** Farther than content is likely to move while it is scrolled once. */
const FAR = 4000;
const near = (a: number, b: number) => Math.abs(a - b) <= NEAR;
const minMax = (list: readonly number[]): [number, number] => list.reduce<[number, number]>(([low, high], n) => [Math.min(low, n), Math.max(high, n)], [Infinity, -Infinity]);

export class Weave<T> {
  private readonly entries: Array<Entry<T>> = [];
  private last: Array<Entry<T>> = [];
  private looks = 0;
  /** Looks that had nothing in common with the one before: something between them may be missing. */
  breaks = 0;
  /** What was seen again. */
  again = 0;

  /** `renew` joins what was known of a thing with what is seen now: a placeholder may have got its text. */
  constructor(private readonly renew: (before: T, now: T) => T = (_before, now) => now) {}

  get units(): T[] { return this.entries.map(({ unit }) => unit.data); }
  get length(): number { return this.entries.length; }

  /** Takes in one look and returns how much of it is new. */
  add(units: ReadonlyArray<Unit<T>>): number {
    this.looks++;
    const before = this.last, known = this.match(units), here = new Set(known);
    let added = 0, at = -1;
    const flows = units.filter(unit => !unit.stuck).length, joined = units.some((unit, i) => !unit.stuck && known[i]);
    if (flows && !joined && before.some(({ unit }) => !unit.stuck)) this.breaks++;
    this.last = units.map((unit, i) => {
      const entry = known[i];
      if (entry) {
        entry.unit = { ...unit, data: this.renew(entry.unit.data, unit.data) };
        entry.seen = this.looks;
        this.again++;
        at = this.entries.lastIndexOf(entry) + 1;
        return entry;
      }
      const made: Entry<T> = { unit, seen: this.looks };
      at = this.spotFor(unit, at, known, i, here);
      this.entries.splice(at++, 0, made);
      added++;
      return made;
    });
    return added;
  }

  /** After what stands before it in this look, and after everything that is no longer there and stood higher. */
  private spotFor(unit: Unit<T>, at: number, known: ReadonlyArray<Entry<T> | undefined>, index: number, here: ReadonlySet<Entry<T> | undefined>): number {
    if (at < 0) {
      const next = known.slice(index).find(entry => entry);
      if (next && !(next.unit.stuck && !unit.stuck)) return this.entries.lastIndexOf(next);
      at = 0;
    }
    if (unit.stuck) return at;
    for (let i = at; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry.seen === this.looks || here.has(entry)) break;
      if (!entry.unit.stuck && entry.unit.y < unit.y - NEAR) at = i + 1;
    }
    return at;
  }

  /** For each unit the thing of an earlier look that it is. */
  private match(units: ReadonlyArray<Unit<T>>): Array<Entry<T> | undefined> {
    const found = new Array<Entry<T> | undefined>(units.length), taken = new Set<Entry<T>>();
    const take = (i: number, entry: Entry<T>) => { found[i] = entry; taken.add(entry); };
    // What stood far above this look cannot be in it, and a page that keeps all its text has a lot of that.
    const flows = units.filter(unit => !unit.stuck).map(({ y }) => y), highest = minMax(flows)[0], above = highest - Math.max(FAR, minMax(flows)[1] - highest);
    const flow = this.last.filter(({ unit }) => !unit.stuck && unit.y >= above), stuck = this.last.filter(({ unit }) => unit.stuck);
    units.forEach((unit, i) => {
      if (!unit.stuck) return;
      const same = stuck.find(entry => !taken.has(entry) && entry.unit.key === unit.key && near(entry.unit.x, unit.x) && unit.top <= entry.unit.top + NEAR && unit.y >= entry.unit.y - NEAR);
      if (same) take(i, same);
    });
    const own = units.map((unit, i) => ({ unit, i })).filter(({ unit }) => !unit.stuck);
    let moved = shift(flow.map(({ unit }) => unit), own.map(({ unit }) => unit)), after = -1;
    for (const { unit, i } of own) {
      const place = flow.findIndex((entry, n) => n > after && !taken.has(entry) && entry.unit.key === unit.key && near(entry.unit.x, unit.x) && near(entry.unit.y + moved, unit.y));
      // Something between this one and the one before has grown: what follows directly has only moved.
      const follows = place < 0 && after >= 0 && flow[after + 1] && !taken.has(flow[after + 1]) && flow[after + 1].unit.key === unit.key && near(flow[after + 1].unit.x, unit.x) ? after + 1 : place;
      if (follows < 0) continue;
      moved = unit.y - flow[follows].unit.y;
      take(i, flow[follows]);
      after = follows;
    }
    // A list that turns out shorter comes back to rows that had left it: they stand before the first one that is known.
    const first = own.findIndex(({ i }) => found[i]);
    for (let n = first - 1, at = first < 0 ? -1 : this.entries.lastIndexOf(found[own[first].i]!) - 1; n >= 0; n--, at--) {
      while (this.entries[at]?.unit.stuck) at--;
      const entry = this.entries[at], { unit, i } = own[n];
      if (!entry || taken.has(entry) || entry.unit.key !== unit.key || !near(entry.unit.x, unit.x)) break;
      take(i, entry);
    }
    // What stands where something else stood, between the same neighbours, is that thing with another text.
    for (const { unit, i } of own) {
      if (found[i]) continue;
      const entry = flow.find(item => !taken.has(item) && near(item.unit.x, unit.x) && near(item.unit.y + moved, unit.y) && item.unit.key !== unit.key);
      if (entry) take(i, entry);
    }
    return found;
  }
}

/**
 * How far everything has moved in the content between two looks. Nothing moves without a reason, so 0 it is, unless the
 * places contradict that more often than they bear it out. Only then does another distance count, the one that fits best.
 */
export function shift(before: ReadonlyArray<Unit<unknown>>, now: ReadonlyArray<Unit<unknown>>): number {
  const at = new Map<string, Array<Unit<unknown>>>(), spots = new Map<number, Array<Unit<unknown>>>();
  const list = <K>(map: Map<K, Array<Unit<unknown>>>, key: K) => { const found = map.get(key) ?? []; map.set(key, found); return found; };
  for (const unit of before) { list(at, unit.key).push(unit); list(spots, Math.round(unit.y / 4)).push(unit); }
  const standing = (y: number, x: number) => [-1, 0, 1].flatMap(step => spots.get(Math.round(y / 4) + step) ?? []).filter(unit => near(unit.y, y) && near(unit.x, x));
  const score = (moved: number) => {
    const keys = new Set<string>();
    let fits = 0, against = 0;
    for (const unit of now) {
      const there = standing(unit.y - moved, unit.x);
      if (there.some(({ key }) => key === unit.key)) { fits++; keys.add(unit.key); } else if (there.length) against++;
    }
    return { fits, against, keys: keys.size };
  };
  const still = score(0);
  if (still.fits > still.against) return 0;
  // Where the two looks have no place in common, one text that is in both proves nothing: it may simply stand there twice.
  const [low, high] = minMax(before.map(({ y }) => y)), [first, last] = minMax(now.map(({ y }) => y)), needed = first <= high && last >= low ? 1 : 3;
  const tries = new Map<number, number>();
  for (const unit of now) for (const other of at.get(unit.key) ?? []) if (near(other.x, unit.x)) { const moved = Math.round(unit.y - other.y); tries.set(moved, (tries.get(moved) ?? 0) + 1); }
  let best = 0, most = still.fits - still.against;
  // The likeliest first; hundreds of equal rows would otherwise be compared with each other.
  for (const [moved] of [...tries].sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0])).slice(0, 40)) {
    const { fits, against, keys } = score(moved);
    if (keys < needed) continue;
    if (fits - against > most || fits - against === most && fits > 0 && Math.abs(moved) < Math.abs(best)) { best = moved; most = fits - against; }
  }
  return best;
}
