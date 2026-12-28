import { currentActor } from '../../audit/Actor.js';
import { belongTogether, stillRuns, type Program } from '../../core/callers.js';

/**
 * The current tab of each caller, which is what a call without a page means (#374).
 *
 * Several programs can share one session: two terminals with the same WAYMARK_SESSION, a script next to the agent that
 * started it. They are one caller with one task, and each still means the tab it used itself. So the tab is kept for each
 * program that said which one it is. A program that has none of its own takes the last one of the session, unless that was
 * chosen by another program that is still running: then there are two at the same time and nobody can say which is meant.
 *
 * What does not help: the sub-agents of one AI tool start a new shell for every command, with nothing in it that tells one
 * from the other. For them the answer names its tab, and `--session` keeps them apart.
 */
export class CurrentTabs extends Map<string, number> {
  private readonly programs = new Map<string, { last?: Program; own: Array<{ program: Program; page: number }> }>();
  constructor(private readonly runs = stillRuns) { super(); }

  override set(key: string, page: number): this {
    const program = currentActor()?.program, known = this.programs?.get(key);
    if (program || known) {
      const own = (known?.own ?? []).filter(entry => !(program && belongTogether(entry.program, program)) && this.runs(entry.program.pid));
      this.programs.set(key, { last: program, own: program ? [...own, { program, page }] : own });
    }
    return super.set(key, page);
  }

  override delete(key: string): boolean { this.programs.delete(key); return super.delete(key); }

  /** A tab that is gone is nobody's current one any more. */
  forget(page: number, key: string): void {
    const known = this.programs.get(key);
    if (known) known.own = known.own.filter(entry => entry.page !== page);
    if (this.get(key) === page) super.delete(key);
  }

  /** The tab a call of `key` without a page means. `others`: programs at work side by side, of which the asking one has no tab. */
  meant(key: string, program = currentActor()?.program): { page?: number; others?: number[] } {
    const known = this.programs.get(key), last = this.get(key);
    if (!known || !program) return { page: last };
    const own = known.own.findLast(entry => belongTogether(entry.program, program));
    if (own) return { page: own.page };
    if (known.last && this.runs(known.last.pid)) return { others: [...new Set(known.own.filter(entry => this.runs(entry.program.pid)).map(entry => entry.page))] };
    return { page: last };
  }
}
