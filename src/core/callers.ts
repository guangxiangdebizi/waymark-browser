import { createHash } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * The program behind a call (#319, #374). The command line sends its number, those of the programs that started it, and
 * the computer they belong to: `4711.900.12@win32/1f0c…` (cli/src/waymark_browser/callers.py). It says whether whoever
 * made a tab can still come back to it, and whether two callers of one session are one program or two at the same time.
 */
export interface Program { pid: number; above: number[] }

let mine: string | undefined;
/** The same words as `computer()` in callers.py. A Linux inside Windows has the same name and other processes. */
export function thisComputer(): string {
  const system = process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
  return mine ??= `${system}/${createHash('sha256').update(hostname().toLowerCase()).digest('hex').slice(0, 12)}`;
}

/** Undefined for a caller that says nothing, or one of another computer, whose numbers name other programs here. */
export function programOf(header: string | undefined, computer = thisComputer()): Program | undefined {
  const [, numbers, where] = /^(\d{1,10}(?:\.\d{1,10}){0,16})@(\S{1,40})$/.exec(header ?? '') ?? [];
  if (!numbers || where !== computer) return undefined;
  const [pid, ...above] = numbers.split('.').map(Number);
  return pid > 0 ? { pid, above } : undefined;
}

/** Whether a program is there. One of another account is, although it may not be asked anything. */
export function stillRuns(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** One started the other, or they are the same: then they work one after the other and mean the same tab. */
export const belongTogether = (a: Program, b: Program): boolean => a.pid === b.pid || a.above.includes(b.pid) || b.above.includes(a.pid);
