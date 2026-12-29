/**
 * What SQLite says of a file that another process has locked (5, 6), of a drive that failed just now (10) and of a disk
 * that is full (13). The same statement works again when that is over.
 */
const PASSES: ReadonlySet<number> = new Set([5, 6, 10, 13]);
export const passes = (error: unknown): boolean => PASSES.has(Number((error as { errcode?: unknown } | undefined)?.errcode) & 0xff);

/** Does the work as soon as the store lets it, for what is lost otherwise, such as the result of a run. `goesOn`: whether there is still time to wait. */
export async function onceFree<T>(work: () => T, goesOn: () => boolean): Promise<T> {
  for (let wait = 250; ; wait = wait < 4000 ? wait * 2 : wait) {
    try { return work(); } catch (error) { if (!passes(error) || !goesOn()) throw error; }
    await new Promise(resolve => { setTimeout(resolve, wait); });
  }
}
