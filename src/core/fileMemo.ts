import { statSync } from 'node:fs';

/** File systems date a change by a clock that ticks, every two seconds on a FAT drive. Two changes within a tick can look like one. */
const TICK_MS = 2000;

/** A file as it looks from outside, and when it last changed. */
function lookOf(path: string): { looks: string; changed: number } {
  try {
    const { mtimeMs, ctimeMs, size } = statSync(path);
    return { looks: `${mtimeMs} ${ctimeMs} ${size}`, changed: Math.max(mtimeMs, ctimeMs) };
  } catch { return { looks: 'none', changed: 0 }; }
}

interface Kept<T> {
  files: ReadonlyMap<string, string>;
  /** Since when the files have looked as they do. */
  since: number;
  /** Read when their last change was longer ago than a tick, so another one would show. */
  settled: boolean;
  outcome: { value: T } | { error: unknown };
}

/**
 * What was made of some files, kept for as long as these look the same: by their times and their size. The lists of the
 * console are made of the same packages every few seconds, and reading and hashing them each time holds up everybody else
 * (#330). A failure is kept like an answer. Whoever gets a value shares it with others and leaves it as it is.
 *
 * This is for looking at packages. Before what is in one runs, it is read anew and its hash is compared.
 */
export class FileMemo<T> {
  private readonly kept = new Map<string, Kept<T>>();

  constructor(private readonly now = () => Date.now()) {}

  /** `make` names each file it goes by, before it reads it; one that is missing too, as it may come. */
  get(key: string, make: (goesBy: (path: string) => string) => T): T {
    const known = this.kept.get(key), now = this.now(), same = known !== undefined && [...known.files].every(([path, looks]) => lookOf(path).looks === looks);
    if (same && known.settled) return this.answer(known);
    const files = new Map<string, string>();
    let changed = 0;
    const goesBy = (path: string) => {
      const look = lookOf(path);
      if (!files.has(path)) files.set(path, look.looks);
      changed = Math.max(changed, look.changed);
      return path;
    };
    let outcome: Kept<T>['outcome'];
    try { outcome = { value: make(goesBy) }; } catch (error) { outcome = { error }; }
    // A file from a computer whose clock is ahead has a change to come; it counts from when it was seen first.
    const since = same ? known.since : now, next = { files, since, settled: now - Math.min(since, changed) > TICK_MS, outcome };
    this.kept.set(key, next);
    return this.answer(next);
  }

  private answer({ outcome }: Kept<T>): T {
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }
}
