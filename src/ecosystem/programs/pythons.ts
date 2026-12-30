import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fromRoot } from '../../core/paths.js';
import { isFullPath } from '../../core/plaza/recipe.js';
import { interpreterFor, onPath, readerFor, THIS_COMPUTER, type Computer } from './interpreter.js';
import { ownModules } from './project.js';
import type { Commanded } from './draft.js';

/** What python/describe_script.py says of a script. */
export interface PythonSays extends Partial<Commanded> { python: string; wrong?: { line: number | null; message: string }; missing?: string[]; traits?: Array<'asks' | 'repeats' | 'paths'> }
/** To read a script takes a tenth of a second; a Python that has not answered by then is none that works. */
const ANSWER_MS = 20_000;

function ask(python: string, before: string[], text: Buffer, folder: string): Promise<PythonSays | undefined> {
  return new Promise(resolve => {
    const child = execFile(python, [...before, fromRoot('python/describe_script.py'), folder], { encoding: 'utf8', timeout: ANSWER_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      try { resolve(error ? undefined : JSON.parse(stdout) as PythonSays); } catch { resolve(undefined); }
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(text);
  });
}

async function under(folder: string, name: RegExp): Promise<string[]> {
  try { return (await readdir(folder)).filter(item => name.test(item)).map(item => join(folder, item)); }
  catch { return []; }
}

/** The Pythons of this computer besides the usual one: installed for the person or for everybody, and those of conda. */
export async function pythonsOf(computer: Computer = THIS_COMPUTER): Promise<string[]> {
  const { platform, env, home, exists, read } = computer, windows = platform === 'win32', name = windows ? 'python.exe' : join('bin', 'python');
  const conda = ['miniconda3', 'anaconda3', 'miniforge3', 'mambaforge'].map(folder => join(home, folder));
  let listed: string[] = [];
  try { listed = read(join(home, '.conda', 'environments.txt')).split(/\r?\n/).map(line => line.trim()).filter(Boolean); } catch { /* no conda */ }
  const installed = windows ? (await Promise.all([join(env.LOCALAPPDATA ?? home, 'Programs', 'Python'), env.ProgramFiles ?? 'C:\\Program Files', 'C:\\'].map(folder => under(folder, /^Python3/)))).flat() : ['/usr/local', '/opt/homebrew', '/usr'];
  const environments = (await Promise.all(conda.map(folder => under(join(folder, 'envs'), /./)))).flat();
  const found = [onPath(windows ? ['python', 'python3'] : ['python3', 'python'], computer), ...[...installed, ...conda, ...environments, ...listed].map(folder => join(folder, name))];
  return [...new Set(found.filter((path): path is string => Boolean(path) && exists(path!)))];
}

/**
 * Asks the Python that would run the script, or, where that one may not be started for it (`trusted`), the usual one. When it lacks packages, the others of this computer are asked too:
 * the one that has them all is most likely the one the script was written with.
 */
export async function pythonSays(text: Buffer, script: string, trusted: boolean, chosen?: string): Promise<{ says?: PythonSays; interpreter?: string; usual: string }> {
  // A pasted text lies nowhere yet.
  const lies = isFullPath(script), { program, before } = interpreterFor('python', script, chosen), folder = lies ? dirname(script) : '', reader = readerFor('python', before[0] === 'run' ? '' : program, trusted);
  const asked = async (python: string) => { const said = await ask(python, [], text, folder), own = lies && said?.missing?.length ? await ownModules(script, said.missing) : undefined; return own ? { ...said!, missing: said!.missing!.filter(name => !own.has(name)) } : said; };
  const says = reader ? await asked(reader) : undefined;
  // Only the one that will run it knows what it lacks. uv brings what the script names, so nothing of that is missing.
  if (reader !== program) return { says: says && { ...says, missing: [] }, usual: program };
  if (chosen || !says?.missing?.length) return { says, usual: program };
  const others = (await pythonsOf()).filter(path => path.toLowerCase() !== program.toLowerCase());
  const answers = await Promise.all(others.map(async path => ({ path, says: await asked(path) })));
  const complete = answers.find(answer => answer.says && !answer.says.wrong && !answer.says.missing?.length);
  return complete ? { says: complete.says, interpreter: complete.path, usual: program } : { says, usual: program };
}
