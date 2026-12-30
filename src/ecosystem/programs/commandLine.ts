import { isFullPath, type ProgramRunner } from '../../core/plaza/recipe.js';

/** What each kind of file is run with. */
const ENDINGS: Readonly<Record<string, ProgramRunner>> = {
  py: 'python', pyw: 'python', mjs: 'node', cjs: 'node', js: 'node', ps1: 'powershell', sh: 'shell', bash: 'shell', bat: 'shell', cmd: 'shell', exe: 'command'
};
export const SCRIPT_ENDINGS = Object.keys(ENDINGS);
export const runnerOf = (file: string): ProgramRunner | undefined => ENDINGS[/\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase() ?? ''];

/** A script as somebody has it at hand: its path, or the whole line with which they start it. */
export interface CommandLine { path: string; interpreter?: string; words: string[]; /** Five fields of a crontab that stood before it. */ cron?: string }

/** Words of a command line, in the way of Windows and of a shell: quotes hold a word together, and a backslash belongs to a path. */
export function wordsIn(line: string): string[] {
  const words: string[] = [];
  let word = '', inside = false, quote = '';
  for (const sign of line) {
    if (quote) { if (sign === quote) quote = ''; else word += sign; continue; }
    if (sign === '"' || sign === "'") { quote = sign; inside = true; continue; }
    if (/\s/.test(sign)) { if (word || inside) words.push(word); word = ''; inside = false; continue; }
    word += sign;
  }
  return word || inside ? [...words, word] : words;
}

/** Cuts a line where a sign of the shell stands outside quotes. */
function parted(line: string, sign: RegExp): string[] {
  const parts: string[] = [];
  let quote = '', from = 0;
  for (let at = 0; at < line.length; at++) {
    if (quote) { if (line[at] === quote) quote = ''; continue; }
    if (line[at] === '"' || line[at] === "'") { quote = line[at]; continue; }
    const [found] = sign.exec(line.slice(at)) ?? [];
    if (found) { parts.push(line.slice(from, at)); from = at + found.length; at = from - 1; }
  }
  return [...parts, line.slice(from)];
}

const joined = (folder: string | undefined, path: string): string => isFullPath(path) || !folder ? path : `${folder.replace(/[\\/]+$/, '')}${folder.includes('\\') || /^[A-Za-z]:/.test(folder) ? '\\' : '/'}${path.replace(/^\.[\\/]/, '')}`;

/**
 * Finds the script in what was pasted: a path with or without quotes, `file:///…`, a command with its arguments, one after
 * `cd folder &&`, or a line of a crontab. Undefined where there is none.
 */
export function commandIn(pasted: string): CommandLine | undefined {
  const line = pasted.trim().split(/\r?\n/).map(part => part.trim()).filter(part => part && !/^(?:#|rem\b|::)/i.test(part)).at(-1) ?? '';
  const url = /^file:\/\/\/?(.+)$/i.exec(line.replace(/^["']|["']$/g, ''));
  if (url) { const path = decodeURIComponent(url[1]); return { path: /^[A-Za-z]:/.test(path) ? path.replaceAll('/', '\\') : `/${path}`, words: [] }; }
  const whole = line.replace(/^["'](.*)["']$/, '$1');
  // A path with spaces, copied without quotes, is one word all the same.
  if (isFullPath(whole) && runnerOf(whole) && !/["']/.test(whole) && !/\.(?:exe|py|js|bat|cmd|sh)\s/i.test(whole)) return { path: whole, words: [] };
  const [, cron, rest = line] = /^((?:[\d*,/-]+\s+){4}[\d*,/\-A-Za-z]+)\s+(.*)$/.exec(line) ?? [];
  let folder: string | undefined;
  for (const part of parted(rest, /^\s*(?:&&|;)\s*/)) {
    const words = wordsIn(parted(part, /^\s+(?:\d?>>?|\|)/)[0]), go = words[0]?.toLowerCase();
    if (go === 'cd' || go === 'pushd') { folder = words.at(-1); continue; }
    const at = words.findIndex((word, place) => runnerOf(word) && !(runnerOf(word) === 'command' && words.slice(place + 1).some(next => runnerOf(next))));
    if (at < 0) continue;
    const before = words.slice(0, at).find(word => isFullPath(word));
    return { path: joined(folder, words[at]), ...(before ? { interpreter: before } : {}), words: words.slice(at + 1), ...(cron ? { cron } : {}) };
  }
  return undefined;
}
