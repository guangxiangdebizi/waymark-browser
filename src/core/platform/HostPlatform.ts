import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

/** What the operating system says about one process. */
export interface ProcessFacts {
  /** When it started, as this system's exact value (Linux: clock ticks since boot). Empty where there is none. */
  startToken: string;
  /** When it started, in ms since 1970. */
  startedAt?: number;
  /** The program and what it runs, without its options: an option may carry a password. */
  command?: string;
}

/**
 * The window in front, when it belongs to one of the processes that were asked about, and since when nobody has used the
 * mouse or the keyboard. `other`: a window of another program, of which nothing more is told, or none, as on a locked
 * screen. `unsaid`: this system has no answer to give. undefined: there was none in time.
 */
export type FrontAnswer = { pid: number; title?: string; idleMs: number } | 'other' | 'unsaid' | undefined;

/** `gone`: no process has this number. undefined: the system did not say, so nothing may be concluded. */
export type ProcessAnswer = ProcessFacts | 'gone' | undefined;

/**
 * What differs between operating systems and is needed in more than one place (#119). A new difference becomes a member
 * here, not another `process.platform` branch where it is used.
 */
export interface Adapters { interfaces: string[]; physical?: string; system?: string; virtual?: boolean; choices?: { name: string; virtual: boolean }[] }

export interface HostPlatform {
  adapters(): Promise<Adapters>;
  readonly id: 'win32' | 'darwin' | 'linux';
  /** The modifier of the editing shortcuts (select all, paste). */
  readonly primaryModifier: 'Meta' | 'Control';
  /** How far two answers about the start of one process may lie apart, in ms. */
  readonly startSpreadMs: number;
  /** The exact start of a process where reading it costs nothing, else ''. Called on every start of Waymark. */
  processStartToken(pid: number): string;
  /**
   * A process that has ended and still has its number: on Linux until its parent has asked how it ended, and its parent is
   * often this process, about to be told (#336). Costs nothing; false where the system does not say.
   */
  hasEnded(pid: number): boolean;
  /** May start a system tool, which takes up to a second on Windows: only for a process that is in the way. */
  describeProcess(pid: number): ProcessAnswer;
  /** Milliseconds since some moment. Sleep counts, setting the computer's clock does not. */
  uptimeMs(): number;
  /** A moment to ask `sleptSince` about later. Costs nothing. */
  sleepMark(): SleepMark;
  /** Whether the computer slept after that moment: what the system itself recorded, not a guess from a gap. undefined: it did not say. */
  sleptSince(mark: SleepMark): Promise<boolean | undefined>;
  /** Starts a system tool, which takes about a second on Windows. A program that moves the mouse by itself counts as a person. */
  inFront(pids: readonly number[]): Promise<FrontAnswer>;
  /** Ends a process and everything it started, at once. Rejects when the system refuses. */
  killProcessTree(pid: number): Promise<void>;
}

export interface SleepMark {
  /** Milliseconds since 1970. */
  at: number;
  /** Linux: how long the computer has slept since it started. */
  asleepMs?: number;
}

/** Like RunTool, without holding up this process. */
export type AskTool = (file: string, args: string[], timeout?: number) => Promise<string>;
export const askTool: AskTool = async (file, args, timeout = 5000) => (await promisify(execFile)(file, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 1024 * 1024 })).stdout;

/**
 * Runs a system tool and returns what it printed; throws like execFileSync. Tests put their own in its place. Patient:
 * it is asked only when a start would otherwise be refused, and a busy Windows took 18 s to start PowerShell (2026-12-23).
 */
export type RunTool = (file: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => string;

export const runTool: RunTool = (file, args, options = {}) => execFileSync(file, args, {
  encoding: 'utf8', timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], ...options
});

/** The tool was ended because its time was up, or the system had no room to start it: another time it may answer. */
export const noTime = (error: unknown): boolean => { const { killed, code } = error as { killed?: boolean; code?: unknown }; return Boolean(killed) || ['EAGAIN', 'ENOMEM', 'EMFILE'].includes(String(code)); };

const COMMAND_LIMIT = 300;

/**
 * A command line up to its first option or address: enough to recognise the program, and nothing of what was passed to
 * it. `parts` is the list of arguments where the system keeps one; otherwise the text is split at spaces outside quotes.
 */
export function programOf(command: string | string[] | null | undefined): string | undefined {
  const parts = Array.isArray(command) ? command : command?.match(/"[^"]*"|\S+/g) ?? [];
  const end = parts.findIndex((part, i) => i > 0 && (/^["']?-/.test(part) || /^\/[\w?]+(?::|$)/.test(part) || part.includes('://') || /^\w+=/.test(part)));
  const shown = (end < 0 ? parts : parts.slice(0, end)).join(' ').trim();
  if (!shown) return undefined;
  return (shown.length > COMMAND_LIMIT ? shown.slice(0, COMMAND_LIMIT) + '…' : shown) + (end < 0 ? '' : ' …');
}
