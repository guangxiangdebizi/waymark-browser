import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { attachParentLifeline } from '../../browser/engine/parentLifeline.js';
import { INSTANCE_ENVIRONMENT, START_ENVIRONMENT } from '../../core/instanceEnvironment.js';
import { host } from '../../core/platform/index.js';
import type { InputValues, ProgramStep } from '../../core/plaza/recipe.js';
import { WaymarkError } from '../../errors.js';
import { commandFor, textOf, variableOf, type Command } from './command.js';
import { failureOf, type Failure } from './failure.js';
import { ProgramLog } from './log.js';
import { ProgramOutput, type ProgramResult, type Progress } from './output.js';

/**
 * Runs a program of a recipe (docs/mounting.md). It is an ordinary process of the person, as if they had started it: no
 * more rights and no fewer. What Waymark adds: it hears its inputs and where to find Waymark, what it says is kept, it has
 * no window, and it ends when its run does, when it is stopped, and when Waymark itself is gone.
 */
export interface ProgramCall {
  step: ProgramStep;
  /** The file to run: one of the person's own, or the one in the copy of its package. */
  file: string;
  inputs: InputValues;
  /** The names of those nobody else may read: they reach the program by its environment and its arguments only. */
  secret: readonly string[];
  /** Beside the record of the run: its log. */
  folder: string;
  /** What the program leaves here stays with the run. */
  files: string;
  /** WAYMARK_URL and the like. */
  tells: Record<string, string>;
  /** What came of the run or the phase before this one. */
  before?: unknown;
  signal: AbortSignal;
  onProgress(progress: Progress): void;
}
export interface ProgramEnd { exit: number | null; ms: number; sha256: string; result?: ProgramResult; last: string[]; failure?: Failure }

export const LOG_FILE = 'log.txt';
/** After it was told to end, or its first process has, so long is waited for the rest of what it says. A browser it left open holds the line for ever. */
const LAST_WORDS_MS = 2000;
/** Shorter than this, a password is a word that stands everywhere, and hiding it would spoil the log. */
const SECRET_LENGTH = 4;

/** The program sees the environment Waymark has, without what tells this Waymark how to be: one the script starts would take itself for it. */
export function environmentOf(inputs: InputValues, tells: Record<string, string>, own: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const names = new Set([...INSTANCE_ENVIRONMENT.filter(name => name !== 'HOME'), ...START_ENVIRONMENT].map(name => `WAYMARK_${name}`)), env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(own)) if (!names.has(name.toUpperCase()) && !/^(?:NODE_OPTIONS|ELECTRON_\w+|NODE_CHANNEL_FD)$/i.test(name)) env[name] = value;
  // Python on Windows writes in the code page of the computer otherwise, and says nothing before it ends.
  return { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...Object.fromEntries(Object.entries(inputs).map(([name, value]) => [variableOf(name), textOf(value)])), ...tells };
}

function hashOf(file: string): string {
  try { if (statSync(file).isFile()) return createHash('sha256').update(readFileSync(file)).digest('hex'); } catch { /* said below */ }
  throw new WaymarkError('USAGE', `${file} is not there. It was moved, renamed or deleted. Nothing ran. Put it back, or add the script again from where it is now.`, { reason: 'PROGRAM_GONE', about: { path: file } });
}

/** Files a program may read instead of its environment. They hold what the record has already, so they go with the program. */
function handOver(call: ProgramCall): { tells: Record<string, string>; clear(): void } {
  const inputs = join(call.folder, 'inputs.json'), before = join(call.folder, 'before.json'), given = [inputs, ...(call.before === undefined ? [] : [before])];
  mkdirSync(call.folder, { recursive: true });
  mkdirSync(call.files, { recursive: true });
  writeFileSync(inputs, JSON.stringify(Object.fromEntries(Object.entries(call.inputs).filter(([name]) => !call.secret.includes(name)))), { mode: 0o600 });
  if (call.before !== undefined) writeFileSync(before, JSON.stringify(call.before), { mode: 0o600 });
  return { tells: { WAYMARK_INPUTS: inputs, WAYMARK_FOLDER: call.files, ...(call.before === undefined ? {} : { WAYMARK_BEFORE: before }) }, clear: () => { for (const file of given) rmSync(file, { force: true }); } };
}

function started({ program, words, cwd, env, verbatim }: Command, around: NodeJS.ProcessEnv): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const refused = (error: NodeJS.ErrnoException) => reject(new WaymarkError('UNSUPPORTED', `${basename(program)} could not be started (${error.code ?? error.message}). Nothing ran.`, { reason: 'PROGRAM_NOT_STARTED', program }));
    try {
      const child = spawn(program, words, { cwd, env: { ...around, ...env }, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], ...(verbatim ? { windowsVerbatimArguments: true } : {}) });
      child.once('error', refused);
      child.once('spawn', () => { child.off('error', refused); child.on('error', () => undefined); resolve(child); });
    } catch (error) { refused(error as NodeJS.ErrnoException); }
  });
}

/** Waits for its end, and ends it when the run is called off. */
function endOf(child: ChildProcess, signal: AbortSignal): Promise<{ exit: number | null; signal: NodeJS.Signals | null }> {
  return new Promise(resolve => {
    let ended: { exit: number | null; signal: NodeJS.Signals | null } | undefined, last: ReturnType<typeof setTimeout> | undefined;
    const done = () => { clearTimeout(last); signal.removeEventListener('abort', stop); child.stdout?.destroy(); child.stderr?.destroy(); resolve(ended ?? { exit: null, signal: null }); };
    const stop = () => { if (child.pid) void host.killProcessTree(child.pid).catch(() => { child.kill(); }); last ??= setTimeout(done, LAST_WORDS_MS * 5); };
    child.once('exit', (exit, by) => { ended = { exit, signal: by }; clearTimeout(last); last = setTimeout(done, LAST_WORDS_MS); });
    child.once('close', (exit, by) => { ended ??= { exit, signal: by }; done(); });
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
}

const hidden = (value: unknown, hide: (text: string) => string): unknown => typeof value === 'string' ? hide(value) : Array.isArray(value) ? value.map(item => hidden(item, hide))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hidden(item, hide)])) : value;

/** Runs it to its end. A program that fails is an answer (`failure`); one that cannot be started throws. */
export async function runProgram(call: ProgramCall): Promise<ProgramEnd> {
  const { step, file, inputs, signal } = call, sha256 = hashOf(file), command = commandFor(step, file, inputs, call.files);
  if (step.sha256 && step.sha256 !== sha256) throw new WaymarkError('ACTION_DENIED', `${file} is not the script that was allowed any more: it has changed since. Nothing ran. Look at it, and add it again.`, { reason: 'PROGRAM_CHANGED', file, sha256 });
  if (step.cwd && !statSync(step.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new WaymarkError('USAGE', `The folder ${step.cwd}, in which ${basename(file)} starts, is not there. Nothing ran.`, { reason: 'FOLDER_GONE' });
  const secrets = call.secret.map(name => String(inputs[name] ?? '')).filter(value => value.length >= SECRET_LENGTH);
  const log = new ProgramLog(join(call.folder, LOG_FILE), secrets), hide = (text: string) => log.hide(text), { tells, clear } = handOver(call), begun = Date.now();
  const output = new ProgramOutput({ progress: ({ now, ...at }) => call.onProgress({ ...at, now: hide(now) }), line: (text, error) => log.line(text, error) });
  try {
    const child = await started(command, environmentOf(inputs, { ...call.tells, ...tells })), letGo = attachParentLifeline(child);
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => output.push(chunk, true));
    const { exit, signal: by } = await endOf(child, signal);
    void letGo();
    const said = output.end(), result = said.result && hidden(said.result, hide) as ProgramResult, last = said.last.map(hide);
    const failure = exit === 0 ? undefined : failureOf({ runner: step.with, program: command.program, file, exit, signal: by, errors: said.errors.map(hide), last });
    return { exit, ms: Date.now() - begun, sha256, ...(result ? { result } : {}), last, ...(failure ? { failure } : {}) };
  } finally {
    await log.end();
    clear();
  }
}
