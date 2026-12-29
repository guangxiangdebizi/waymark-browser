import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join } from 'node:path';
import type { ProgramRunner } from '../../core/plaza/recipe.js';
import { WaymarkError } from '../../errors.js';

/** What starts a script: a program, the words before the script, and what its environment needs besides. */
export interface Interpreter { program: string; before: string[]; env?: Record<string, string> }

export interface Computer { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; exists(path: string): boolean; size(path: string): number; home: string; read(path: string): string; /** The program Waymark itself runs in, and whether that is Electron. */ own: { path: string; electron: boolean } }
export const THIS_COMPUTER: Computer = {
  platform: process.platform, env: process.env, exists: existsSync, home: homedir(), read: path => readFileSync(path, 'utf8'),
  size: path => { try { return statSync(path).size; } catch { return -1; } }, own: { path: process.execPath, electron: Boolean(process.versions.electron) }
};

/** A program on the search path. Windows puts placeholders of no size there, which open the shop instead of Python. */
export function onPath(names: string[], { platform, env, exists, size }: Computer): string | undefined {
  const windows = platform === 'win32', folders = String(env.PATH ?? env.Path ?? '').split(windows ? ';' : delimiter).filter(Boolean);
  for (const name of names) for (const folder of folders) {
    const path = join(folder.replace(/^"|"$/g, ''), windows && !extname(name) ? `${name}.exe` : name);
    if (exists(path) && !(windows && /\\WindowsApps\\/i.test(path) && size(path) <= 0)) return path;
  }
  return undefined;
}

/** The Python environment a script was written in stands beside it, or beside the project it belongs to. */
function environmentOf(script: string, computer: Computer): string | undefined {
  const python = computer.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  let folder = dirname(script);
  for (let up = 0; up < 4; up++) {
    for (const name of ['.venv', 'venv', 'env']) { const path = join(folder, name, ...python); if (computer.exists(path)) return path; }
    const above = dirname(folder);
    // A project ends where its repository does; above it are other people's environments.
    if (above === folder || computer.exists(join(folder, '.git'))) return undefined;
    folder = above;
  }
  return undefined;
}

/** `# /// script`: the script names the packages it needs, and uv brings them (PEP 723). */
const namesPackages = (script: string, computer: Computer): boolean => { try { return /^# \/\/\/ script\s*$/m.test(computer.read(script)); } catch { return false; } };

function python(script: string, computer: Computer): Interpreter | undefined {
  const own = environmentOf(script, computer), uv = !own && namesPackages(script, computer) ? onPath(['uv'], computer) : undefined;
  if (uv) return { program: uv, before: ['run', '--script'] };
  const program = own ?? usualPython(computer);
  return program ? { program, before: ['-u'] } : undefined;
}

function usualPython(computer: Computer): string | undefined {
  const found = onPath(computer.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python'], computer), remembered = join(computer.env.WAYMARK_HOME || join(computer.home, '.waymark'), 'python-path');
  // The Python that Waymark's own command line was installed with is better than none.
  const last = !found && computer.exists(remembered) ? computer.read(remembered).trim() : undefined;
  return found ?? (last && computer.exists(last) ? last : undefined);
}

function node({ own, ...computer }: Computer): Interpreter {
  const program = onPath(['node'], { own, ...computer });
  if (program) return { program, before: [] };
  // The desktop app is a Node too, when it is told so.
  return own.electron ? { program: own.path, before: [], env: { ELECTRON_RUN_AS_NODE: '1' } } : { program: own.path, before: [] };
}

function powershell(computer: Computer): Interpreter | undefined {
  const usual = join(computer.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const program = onPath(['pwsh'], computer) ?? (computer.platform === 'win32' && computer.exists(usual) ? usual : undefined);
  return program ? { program, before: ['-NoProfile', '-NonInteractive', ...(computer.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : []), '-Command'] } : undefined;
}

export const isBatch = (file: string): boolean => /\.(?:bat|cmd)$/i.test(file);

function shell(script: string, computer: Computer): Interpreter | undefined {
  // cmd reads its own language, and Git's bash the other one. How its line is written is a matter of its own (command.ts).
  if (isBatch(script)) return computer.platform === 'win32' ? { program: computer.env.ComSpec ?? 'cmd.exe', before: [] } : undefined;
  const git = [computer.env.ProgramFiles, computer.env['ProgramFiles(x86)'], computer.env.LOCALAPPDATA && join(computer.env.LOCALAPPDATA, 'Programs')].flatMap(folder => folder ? [join(folder, 'Git', 'bin', 'bash.exe')] : []);
  // bash.exe of Windows itself belongs to its Linux, where the paths of this computer have other names.
  const program = computer.platform === 'win32' ? git.find(computer.exists) : onPath(['bash', 'sh'], computer);
  return program ? { program, before: [] } : undefined;
}

const KINDS = { python: /^(?:python|pypy)[\d.]*w?(?:\.exe)?$/i, powershell: /^(?:powershell|pwsh)(?:\.exe)?$/i };
/**
 * What reads a script that is not to be run. It gets the script at its input, and there a shell would run it: so it is
 * of the right kind, and where somebody else has named the program or laid it beside the script, it is the one this
 * computer has anyway.
 */
export function readerFor(runner: keyof typeof KINDS, program: string, trusted: boolean, computer = THIS_COMPUTER): string | undefined {
  return trusted && KINDS[runner].test(basename(program)) ? program : runner === 'python' ? usualPython(computer) : powershell(computer)?.program;
}

const NAMES: Partial<Record<ProgramRunner, string>> = { python: 'Python 3', powershell: 'PowerShell' };
const GET: Record<string, string> = { python: 'Install Python from python.org and run it again, or name the full path of another one.', powershell: 'PowerShell is part of Windows; elsewhere install pwsh.', shell: 'On Windows, scripts for bash need Git for Windows, and .bat files run only there.' };

/** What starts this script here. A person may name another program of the same kind. Refuses with what is missing and how to get it. */
export function interpreterFor(runner: ProgramRunner, script: string, chosen?: string, computer = THIS_COMPUTER): Interpreter {
  if (chosen && !computer.exists(chosen)) throw new WaymarkError('UNSUPPORTED', `${chosen} is not there any more, and it was to run ${script}. Nothing ran. Choose another one, or leave it out to use the usual one.`, { reason: 'NO_INTERPRETER', runner });
  if (runner === 'command' && !isBatch(script)) return { program: script, before: [] };
  const found = runner === 'python' ? python(script, computer) : runner === 'node' ? node(computer) : runner === 'powershell' ? powershell(computer) : shell(script, computer);
  if (chosen) return { ...found, program: chosen, before: runner === 'python' ? ['-u'] : found?.before ?? [] };
  if (found) return found;
  throw new WaymarkError('UNSUPPORTED', `There is no ${NAMES[runner] ?? 'shell'} on this computer to run ${script}. Nothing ran. ${GET[runner] ?? GET.shell}`, { reason: 'NO_INTERPRETER', runner });
}
