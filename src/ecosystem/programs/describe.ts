import { statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { isFullPath, type ProgramArg, type ProgramRunner, type RecipeInputs } from '../../core/plaza/recipe.js';
import { WaymarkError } from '../../errors.js';
import { commandIn, runnerOf, SCRIPT_ENDINGS, type CommandLine } from './commandLine.js';
import { formOf, type Commanded, type MountDraft, type MountNote, type Wanted } from './draft.js';
import { packageOf } from './failure.js';
import { headerOf } from './header.js';
import { callsOf } from './literals.js';
import { legacyEncoding } from './output.js';
import { powershellSays } from './powershell.js';
import { pythonSays } from './pythons.js';

/**
 * Reads a script and says what automation it would be: what it is called, what it wants to be told, and what stands
 * against running it by itself. The script is only read. Python and PowerShell read their own, because they know them;
 * for JavaScript the usual ways to name an option are looked for, and for a shell the numbers of its arguments.
 */

/** What was recognised in the script itself; its header (header.ts) goes before it. */
interface Recognised extends Commanded { notes: MountNote[]; interpreter?: string }

function decoded(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : legacyEncoding()).decode(bytes); }
}

const mistake = (wrong: { line: number | null; message: string }): MountNote => ({ code: 'MISTAKE', about: { line: wrong.line ?? 0, message: wrong.message }, text: `The script has a mistake in line ${wrong.line}: ${wrong.message}` });
const ASKS: MountNote = { code: 'ASKS', text: 'The script waits for somebody to type something. Nobody is there when it runs by itself, so let it take that as an argument; it is then a field here.' };
const REPEATS: MountNote = { code: 'REPEATS', text: 'The script repeats itself without an end. Waymark can do that: take the loop out, and say here how often it runs. Otherwise it is ended when its time is over.' };
const NOT_READ: MountNote = { code: 'NOT_READ', text: 'What the script wants to be told could not be read. It runs all the same; fields can be added here.' };

/** Whose script it is: `trusted` by a person who has it before them and named what starts it. */
interface How { interpreter?: string; alone: boolean; trusted: boolean }

async function python(bytes: Buffer, file: string, { interpreter: chosen, alone, trusted }: How): Promise<Recognised> {
  const { says, interpreter, usual } = await pythonSays(bytes, file, trusted, chosen);
  if (!says) return { inputs: [], notes: [NOT_READ] };
  const { missing = [], traits = [], about, inputs = [], commands } = says, packages = [...new Set(missing.map(packageOf))].join(' ');
  return { about, inputs, commands, ...(interpreter ? { interpreter } : {}), notes: [
    ...(says.wrong ? [mistake(says.wrong)] : []),
    ...(interpreter ? [{ code: 'OTHER_PYTHON' as const, about: { python: interpreter, usual }, text: `It runs with ${interpreter}, which has all the packages it needs; the usual Python (${usual}) does not.` }] : []),
    ...(missing.length ? [{ code: 'PACKAGES_MISSING' as const, about: { packages, python: usual }, text: `The Python on this computer does not have: ${packages}. Install them with: "${usual}" -m pip install ${packages}${alone ? '. If one of them is a file that lies beside the script, give the path of the script instead of its text.' : ''}` }] : []),
    ...(traits.includes('asks') ? [ASKS] : []), ...(traits.includes('repeats') ? [REPEATS] : [])
  ] };
}

async function powershell(bytes: Buffer, file: string, { interpreter, trusted }: How): Promise<Recognised> {
  const says = await powershellSays(bytes, file, trusted, interpreter);
  if (!says) return { inputs: [], notes: [NOT_READ] };
  return { about: says.about ?? undefined, inputs: says.inputs, notes: [...(says.wrong ? [mistake(says.wrong)] : []), ...(says.asks ? [ASKS] : [])] };
}

type Said = Record<string, unknown>;
const isSaid = (value: unknown): value is Said => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const usualOf = (value: unknown): Wanted['default'] => ['string', 'number', 'boolean'].includes(typeof value) || Array.isArray(value) ? value as Wanted['default'] : undefined;

/** commander and yargs begin each command with `.command('trends <shop>')`, and what follows is its own. */
function nodeCommands(text: string): Commanded {
  const [first, ...rest] = text.split(/(?=\.command\s*\(\s*['"`][\w:-]+)/), commands = Object.fromEntries(rest.map(part => [/['"`]([\w:-]+)/.exec(part)![1], { inputs: nodeWants(part) }]));
  return rest.length ? { inputs: nodeWants(first), commands } : { inputs: nodeWants(text) };
}

/** parseArgs of Node, then commander, then yargs. */
function nodeWants(text: string): Wanted[] {
  const [parse] = callsOf(text, /\bparseArgs/), options = isSaid(parse?.[0]) ? parse[0].options : undefined;
  if (isSaid(options)) return Object.entries(options).filter((entry): entry is [string, Said] => isSaid(entry[1])).map(([name, { type, multiple, default: usual }]) =>
    ({ name, flag: `--${name}`, type: type === 'boolean' ? 'boolean' : 'string', ...(multiple === true ? { list: true, each: true } : {}), default: usualOf(usual) }));
  const wanted = [...callsOf(text, /\.(?:required)?[Oo]ption/)].flatMap(([names, second, third]): Wanted[] => {
    if (typeof names !== 'string') return [];
    if (isSaid(second)) return [{ name: names, flag: `--${names}`, type: ['boolean', 'number'].includes(String(second.type)) ? String(second.type) : 'string', help: typeof second.describe === 'string' ? second.describe : typeof second.description === 'string' ? second.description : undefined, choices: Array.isArray(second.choices) ? second.choices.map(String) : undefined, default: usualOf(second.default), required: second.demandOption === true, ...(second.type === 'array' || second.array === true ? { list: true } : {}) }];
    const flag = /--[\w-]+/.exec(names)?.[0] ?? /-\w/.exec(names)?.[0], takes = /[<[]([^\]>]+)[\]>]/.exec(names)?.[1];
    return flag ? [{ name: flag, flag, type: takes ? 'string' : 'boolean', help: typeof second === 'string' ? second : undefined, default: usualOf(third), ...(takes?.endsWith('...') ? { list: true } : {}), required: new RegExp(`\\.requiredOption\\s*\\(\\s*['"\`]${names.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text) }] : [];
  });
  return wanted.length ? wanted : numbered(text, /process\.argv\[(\d+)\]/g, 1);
}

/** `$1` and `%2`: as many words as the highest number. `from`: which number is the last that is none of them. */
function numbered(text: string, sign: RegExp, from = 0): Wanted[] {
  const most = Math.max(0, ...[...text.matchAll(sign)].map(([, number]) => Number(number) - from).filter(number => number <= 9));
  return Array.from({ length: most }, (_, place) => ({ name: `arg${place + 1}` }));
}

function shell(text: string, batch: boolean): Recognised {
  const code = text.split(/\r?\n/).filter(line => !/^\s*(?:#|::|rem\b)/i.test(line)).join('\n');
  return { inputs: numbered(code, batch ? /%~?[a-z]*([1-9])/gi : /\$\{?([1-9])/g), notes: /^\s*(?:@?pause\b|set\s+\/p|read\s+)/im.test(code) ? [ASKS] : [] };
}

async function recognised(runner: ProgramRunner, bytes: Buffer, text: string, file: string, how: How): Promise<Recognised> {
  try {
    if (runner === 'python') return await python(bytes, file, how);
    if (runner === 'powershell') return await powershell(Buffer.from(text), file, how);
  } catch (error) {
    if (error instanceof WaymarkError && error.data.reason === 'NO_INTERPRETER') return { inputs: [], notes: [{ code: 'NO_INTERPRETER', about: { runner }, text: error.message }] };
    throw error;
  }
  if (runner === 'node') return { ...nodeCommands(text), notes: /while\s*\(\s*true\s*\)|setInterval\s*\(/.test(text) ? [REPEATS] : [] };
  return runner === 'shell' ? shell(text, /\.(?:bat|cmd)$/i.test(file)) : { inputs: [], notes: [] };
}

/** What a pasted text is written in, where no name of a file says so. */
export function guessRunner(text: string): { runner: ProgramRunner; file: string } | undefined {
  const first = /^#!.*?\b(python|node|bash|sh|pwsh)/.exec(text)?.[1];
  if (first === 'python' || !first && /^\s*(?:import \w|from [\w.]+ import |def \w+\(|print\(|if __name__)/m.test(text) && !/^\s*import .* from ['"]/m.test(text)) return { runner: 'python', file: 'script.py' };
  if (first === 'node' || !first && /^\s*(?:const|let|import) .*(?:=|from )|require\(|console\.log\(|=>\s*[{(]/m.test(text)) return { runner: 'node', file: /\brequire\(/.test(text) ? 'script.cjs' : 'script.mjs' };
  if (first === 'pwsh' || !first && /^\s*(?:param\s*\(|\$\w+\s*=|(?:Get|Set|New|Write|Invoke|Start|Remove|Copy|Import|Export)-\w+)/im.test(text)) return { runner: 'powershell', file: 'script.ps1' };
  if (!first && /^\s*@?echo off|^\s*(?:set|rem|copy|xcopy|robocopy|del|start) /im.test(text)) return { runner: 'shell', file: 'script.bat' };
  return first || /^\s*(?:echo|curl|cd|export|for|if \[) /m.test(text) ? { runner: 'shell', file: 'script.sh' } : undefined;
}

/**
 * The command of the script that a line names, with the words up to there, which stay as they are: what stands before it
 * is for the script and what follows is for the command. One that has commands and is told none has no form, because its
 * options would be those of all of them.
 */
function commandOn(script: Commanded, words: string[]): { chosen: Commanded; path: string[]; fixed: string[]; rest: string[]; open: string[] } {
  let chosen = script, at = 0;
  const path: string[] = [], next = () => words.findIndex((word, place) => place >= at && Object.hasOwn(chosen.commands ?? {}, word));
  for (let place = next(); place >= 0; place = next()) { path.push(words[place]); chosen = chosen.commands![words[place]]; at = place + 1; }
  const open = Object.keys(chosen.commands ?? {});
  return { chosen: open.length ? { ...chosen, inputs: [] } : chosen, path, fixed: words.slice(0, at), rest: words.slice(at), open };
}
const COMMANDS = (names: string[]): MountNote => ({ code: 'COMMANDS', about: { count: names.length }, text: `The script has ${names.length} commands of its own: ${names.join(', ')}. Put the one you mean first among its words.` });

/** The words somebody starts it with become what the form begins with; what no field takes stays as it is. */
export function prefilled({ inputs, args }: { inputs: RecipeInputs; args: ProgramArg[] }, words: string[]): { inputs: RecipeInputs; args: ProgramArg[] } {
  if (!words.length) return { inputs, args };
  const properties = structuredClone(inputs.properties), rest: string[] = [], filled = new Set<string>(), begin = (name: string, said: string[]) => {
    const field = properties[name];
    filled.add(name);
    if (field.type === 'array') field.default = [...(field.default ?? []), ...said].map(value => 'type' in field.items && field.items.type !== 'string' ? Number(value) : value);
    else if (field.type === 'boolean') field.default = true;
    else if (field.type === 'string') { if (field.format !== 'secret' && (!field.enum || field.enum.includes(said[0]))) field.default = said[0]; } else if (Number.isFinite(Number(said[0]))) field.default = Number(said[0]);
  };
  const flagged = new Map(args.flatMap(arg => typeof arg === 'object' && arg.flag ? [[arg.flag, arg.input] as const] : [])), places = args.flatMap(arg => typeof arg === 'object' && !arg.flag ? [arg.input] : []);
  for (let at = 0; at < words.length; at++) {
    const [flag, tied] = words[at].startsWith('--') && words[at].includes('=') ? [words[at].slice(0, words[at].indexOf('=')), words[at].slice(words[at].indexOf('=') + 1)] : [words[at], undefined], name = flagged.get(flag);
    if (name) {
      const field = properties[name], said = tied !== undefined ? [tied] : [];
      // A list goes on until the next word that is a flag; -5 is none.
      if (field.type !== 'boolean' && tied === undefined) while (at + 1 < words.length && !/^--?[A-Za-z]/.test(words[at + 1]) && (!said.length || field.type === 'array')) said.push(words[++at]);
      begin(name, said);
    } else if (!words[at].startsWith('-') && places.length) begin(properties[places[0]].type === 'array' ? places[0] : places.shift()!, [words[at]]);
    else rest.push(words[at]);
  }
  return { inputs: { ...inputs, properties, required: inputs.required }, args: [...rest, ...args] };
}

/** Finds the file, whatever way it was named. A folder answers with the scripts in it. */
async function located(pasted: string): Promise<CommandLine & { bytes: Buffer }> {
  const found = commandIn(pasted) ?? { path: pasted.trim().replace(/^["']|["']$/g, ''), words: [] }, { path } = found;
  if (!isFullPath(path)) throw new WaymarkError('USAGE', `Give the full path of the script, such as C:\\work\\check.py. In "${pasted.trim().slice(0, 120)}" there is none.`, { reason: 'SCRIPT_PATH' });
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info) throw new WaymarkError('USAGE', `${path} is not there. Check the path; on Windows, Shift and a right click on the file offers "Copy as path".`, { reason: 'SCRIPT_GONE', path });
  if (info.isDirectory()) {
    const scripts = (await readdir(path)).filter(name => SCRIPT_ENDINGS.includes(extname(name).slice(1).toLowerCase())).map(name => join(path, name));
    throw new WaymarkError('USAGE', `${path} is a folder. ${scripts.length ? 'Choose the script in it.' : 'There is no script in it.'}`, { reason: 'SCRIPT_FOLDER', path, scripts });
  }
  return { ...found, bytes: await readFile(path) };
}

const titled = (file: string): string => basename(file, extname(file)).replace(/[_-]+/g, ' ').trim() || basename(file);
const firstLine = (about = ''): string => about.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';

export interface ScriptSource { path?: string; file?: string; content?: string }

/**
 * The draft of an automation from a script: a path or a whole command line in `path`, or its text in `content` with the
 * name of its `file`. `trusted`: a person asks, so the Python they named, or the one of the script's project, may read it.
 */
export async function describeScript({ path, file, content }: ScriptSource, trusted = true): Promise<MountDraft> {
  // Somebody who has one box puts a path where a text may stand.
  const line = content !== undefined && !file && !content.trim().includes('\n') ? commandIn(content) : undefined, given = path ?? line?.path;
  if (given === undefined && !content?.trim()) throw new WaymarkError('USAGE', 'Give the path of a script, or its text.', { reason: 'SCRIPT_PATH' });
  const there = given === undefined ? undefined : await located(path ?? content!), guessed = there ? undefined : file && runnerOf(file) ? { runner: runnerOf(file)!, file: basename(file) } : guessRunner(content!);
  const runner = there ? runnerOf(there.path) ?? guessRunner(decoded(there.bytes))?.runner : guessed?.runner, name = there ? basename(there.path) : file ? basename(file) : guessed?.file;
  if (!runner || !name) throw new WaymarkError('USAGE', `${name ?? 'This text'} is no script Waymark knows how to start. It starts ${SCRIPT_ENDINGS.map(ending => `.${ending}`).join(', ')} files.${/\.ipynb$/i.test(name ?? '') ? ' A notebook becomes a script with: jupyter nbconvert --to script.' : ''}`, { reason: 'SCRIPT_KIND' });
  const bytes = there?.bytes ?? Buffer.from(content!), text = runner === 'command' ? '' : decoded(bytes), header = headerOf(text);
  const found = await recognised(runner, bytes, text, there?.path ?? name, { interpreter: there?.interpreter, alone: !there, trusted });
  const { chosen, path: command, fixed, rest, open } = commandOn(found, there?.words ?? []), wanted = [...header.inputs, ...chosen.inputs.filter(item => !header.inputs.some(own => own.flag && own.flag === item.flag))];
  const { inputs, args } = prefilled(formOf(wanted), rest), form = { inputs, args: [...fixed, ...args] };
  const about = (header.about ?? chosen.about ?? found.about ?? '').trim(), title = command.length ? '' : firstLine(about), interpreter = there?.interpreter ?? found.interpreter;
  return {
    name: [header.name ?? (title && title.length <= 40 ? title.replace(/[.。]$/, '') : titled(name)), ...command].join(' ').slice(0, 80), description: about.slice(0, 600),
    source: there ? { path: there.path } : { file: name, content: text }, with: runner, ...(interpreter ? { interpreter } : {}), ...form, effect: header.effect ?? 'draft',
    ...(header.limitMinutes ? { limitMinutes: header.limitMinutes } : {}), ...(header.when ?? there?.cron ? { when: header.when ?? there!.cron } : {}), notes: [...found.notes, ...(open.length ? [COMMANDS(open)] : [])]
  };
}
