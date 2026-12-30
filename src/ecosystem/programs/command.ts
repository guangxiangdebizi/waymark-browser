import { posix, win32 } from 'node:path';
import { isFullPath, type InputValues, type ProgramStep } from '../../core/plaza/recipe.js';
import { WaymarkError } from '../../errors.js';
import { interpreterFor, isBatch, THIS_COMPUTER, type Computer } from './interpreter.js';

/** A program ready to be started: spawn takes these as they are. */
export interface Command { program: string; words: string[]; cwd: string; env: Record<string, string>; /** The words are one line that is quoted already, for cmd.exe. */ verbatim?: true }

/** cmd.exe reads these as its own language, inside quotes too (CVE-2024-27980), and there is no safe way to write them. */
const CMD_READS = /[&|<>^%!"\r\n]/;

/** A value after its flag. One that begins with a dash would be taken for a flag itself, so it is tied to its own. */
const flagged = (flag: string, value: string): string[] => value.startsWith('-') && flag.startsWith('--') ? [`${flag}=${value}`] : [flag, value];
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === '' || Array.isArray(value) && !value.length;

/** The words after the script. An input that is left empty leaves its flag out too, so the script uses its own default. One without a flag is known by its place, so it stays there, empty, where another one follows. */
export function wordsOf({ args }: Pick<ProgramStep, 'args'>, inputs: InputValues): string[] {
  const last = args.findLastIndex(arg => typeof arg === 'object' && !arg.flag && !isEmpty(inputs[arg.input]));
  return args.flatMap((arg, at) => {
    if (typeof arg === 'string') return [arg];
    const value = inputs[arg.input], { flag } = arg;
    if (isEmpty(value) || value === false) return at < last && !flag && !Array.isArray(value) ? [''] : [];
    if (value === true) return flag ? [flag] : [];
    const words = (Array.isArray(value) ? value : [value]).map(String);
    if (!flag) return words;
    return arg.each || words.length === 1 ? words.flatMap(word => flagged(flag, word)) : [flag, ...words];
  });
}

/** Begins as an option does. "-5" is a number, and "- shoes" is a line of a list. */
const OPTION = /^(?:--?[\p{L}_?@#]|--$)/u;
/**
 * The first value that a script would take for an option of its own: one without a flag that it is tied to. A person who
 * fills in a form may mean that; what a page says may not choose the file a script writes. PowerShell gets values apart
 * from its line.
 */
export function takenForOptions(steps: ReadonlyArray<Pick<ProgramStep, 'args' | 'with'>>, inputs: InputValues): { input: string; word: string } | undefined {
  for (const arg of steps.flatMap(step => step.with === 'powershell' ? [] : step.args)) if (typeof arg !== 'string') {
    const word = wordsOf({ args: [arg] }, inputs).find(word => OPTION.test(word) && word !== arg.flag && !(arg.flag && word.startsWith(`${arg.flag}=`)));
    if (word !== undefined) return { input: arg.input, word };
  }
  return undefined;
}

/** Its own output goes in the code page of the computer, which has no sign for most languages. What a tool writes that it starts stays as it is. */
const IN_UTF8 = 'try { & { $utf8 = New-Object Text.UTF8Encoding $false; $out = New-Object IO.StreamWriter ([Console]::OpenStandardOutput()), $utf8; $out.AutoFlush = $true; [Console]::SetOut($out); $err = New-Object IO.StreamWriter ([Console]::OpenStandardError()), $utf8; $err.AutoFlush = $true; [Console]::SetError($err) } } catch { }';
/** The code of the script, and not that of the last tool it has started. */
const ITS_END = 'if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }';
const PARAMETER = /^-[\p{L}_][\p{L}\p{N}_]*$/u;
/** Between single quotes PowerShell reads nothing but the quotes themselves, of which it knows five. */
const quoted = (text: string): string => `'${text.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;

/**
 * The line that starts a script in PowerShell's own language. Its `-File` knows only words: a list loses all but its first
 * value, which goes to the next parameter, and a yes/no cannot be said at all. What somebody has filled in is no part of
 * the line, which takes it from the environment (`variableOf`).
 */
function powershellLine({ args }: Pick<ProgramStep, 'args'>, file: string, inputs: InputValues): string {
  const words = args.flatMap(arg => {
    if (typeof arg === 'string') return [PARAMETER.test(arg) ? arg : quoted(arg)];
    const value = inputs[arg.input], flag = arg.flag && PARAMETER.test(arg.flag) ? arg.flag : undefined, given = `$env:${variableOf(arg.input)}`;
    if (isEmpty(value) || arg.flag && !flag) return [];
    if (typeof value === 'boolean') return flag ? [`${flag}:$${value}`] : [];
    return [...(flag ? [flag] : []), Array.isArray(value) ? `(${given} -split '\\n')` : given];
  });
  return [IN_UTF8, ['&', quoted(file), ...words].join(' '), ITS_END].join('; ');
}

/** One line for cmd.exe, which takes the outermost quotes off by itself. `utf8`: it reads the file in that, and not in the code page of the computer. */
function batchLine(file: string, words: string[], utf8 = false): string[] {
  const bad = [file, ...words].find(word => CMD_READS.test(word));
  if (bad !== undefined) throw new WaymarkError('USAGE', `${win32.basename(file)} is a batch file, and in "${bad.slice(0, 80)}" the command line of Windows would run a part as a command of its own. Nothing ran. Leave out the characters & | < > ^ % ! " there, or let the script read the value from its environment (WAYMARK_INPUT_…).`, { reason: 'BATCH_ARGUMENT' });
  return ['/d', '/s', '/c', `"${utf8 ? 'chcp 65001>nul & ' : ''}${[file, ...words].map(word => /[\s()=,;]/.test(word) || !word ? `"${word}"` : word).join(' ')}"`];
}

/** `folder`: that of the run. A script a package brings starts there, so what it writes stays with the run; one of the person's own starts where it lies. */
export function commandFor(step: ProgramStep, file: string, inputs: InputValues, folder: string, computer: Computer = THIS_COMPUTER): Command {
  const { basename, dirname } = computer.platform === 'win32' ? win32 : posix;
  const { program, before, env = {} } = interpreterFor(step.with, file, step.interpreter, computer), words = wordsOf(step, inputs), cwd = step.cwd ?? (isFullPath(step.run) ? dirname(file) : folder);
  if (step.with === 'powershell') return { program, words: [...before, powershellLine(step, file, inputs)], cwd, env };
  if (isBatch(file) && computer.platform === 'win32') {
    // The folder of a script may have signs in its name that cmd.exe reads as its own; started from there, only the name of the file is on the line.
    const near = CMD_READS.test(dirname(file)) && cwd === dirname(file) ? `.\\${basename(file)}` : file;
    return { program, words: batchLine(near, words, !isFullPath(step.run) && /[^\0-\x7f]/.test(computer.read(file))), cwd, env, verbatim: true };
  }
  return { program, words: [...before, ...(program === file ? [] : [file]), ...words], cwd, env };
}

/** So many signs of values fit on the line of a program, beside the program, the script and its other words: Windows takes 32,767, and cmd.exe 8,191. PowerShell reads its values from the environment. */
export const wordRoom = ({ with: runner, run }: Pick<ProgramStep, 'with' | 'run'>, { platform }: Pick<Computer, 'platform'> = THIS_COMPUTER): number =>
  runner === 'powershell' ? Infinity : platform !== 'win32' ? 100_000 : isBatch(run) ? 5000 : 24_000;

/** `creatorList` is WAYMARK_INPUT_CREATOR_LIST. */
export const variableOf = (name: string): string => `WAYMARK_INPUT_${name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`;
/** An input as text: a list has a line for each value, and a table is JSON. */
export function textOf(value: unknown): string {
  if (Array.isArray(value)) return value.every(item => typeof item !== 'object' || item === null) ? value.join('\n') : JSON.stringify(value);
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
}
