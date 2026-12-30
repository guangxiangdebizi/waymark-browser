import type { InputField, ProgramArg, RecipeInputs } from '../../core/plaza/recipe.js';
import type { Wanted } from './draft.js';

/** The words somebody starts a script with today, as the first answers of its form. */
interface Form { inputs: RecipeInputs; args: ProgramArg[] }
/** An option that a word names, and the value that is tied to it: `--day=3`, `-d3`, `-Days:3`. */
interface Named { input: string; tied?: string }

/** `-5` is a number and `-` the standard input. */
const isFlag = (word: string): boolean => /^--?[A-Za-z]/.test(word);

/** Reads a word as one of the options, by all the names each of them has. */
class Options {
  private readonly names = new Map<string, string>();
  constructor(args: ProgramArg[], wanted: Wanted[], private readonly isYesNo: (input: string) => boolean) {
    const also = new Map(wanted.flatMap(({ flag, also }) => flag && also ? [[flag, also] as const] : []));
    for (const arg of args) if (typeof arg === 'object' && arg.flag) for (const name of [arg.flag, ...also.get(arg.flag) ?? []]) this.names.set(name, arg.input);
  }

  /** Several for `-vq`. Undefined: no option that was read in the script has this name. */
  in(word: string): Named[] | undefined {
    const whole = this.names.get(word), [, name = word, tied] = /^(--?[A-Za-z][\w-]*)[=:]([^]*)$/.exec(word) ?? [];
    if (whole) return [{ input: whole }];
    const input = this.names.get(name) ?? this.inPowerShell(name);
    return input ? [{ input, tied }] : this.letters(word);
  }

  /** PowerShell takes capital letters for small ones, and the beginning of a name for the name. */
  private inPowerShell(name: string): string | undefined {
    const long = [...this.names].filter(([flag]) => /^-[A-Za-z]\w/.test(flag)), said = name.toLowerCase(), fit = long.filter(([flag]) => flag.toLowerCase().startsWith(said));
    return (long.find(([flag]) => flag.toLowerCase() === said) ?? (fit.length === 1 ? fit[0] : undefined))?.[1];
  }

  /** `-d3`, and `-vq` for `-v -q`. */
  private letters(word: string): Named[] | undefined {
    const found: Named[] = [];
    if (!/^-[A-Za-z]./.test(word)) return undefined;
    for (let at = 1; at < word.length; at++) {
      const input = this.names.get(`-${word[at]}`);
      if (!input) return undefined;
      if (!this.isYesNo(input)) return [...found, { input, tied: word.slice(at + 1).replace(/^=/, '') || undefined }];
      found.push({ input });
    }
    return found;
  }
}

/** What a field begins with when a line names these values. */
function begun(field: InputField, said: string[]): InputField {
  const [first] = said;
  if (field.type === 'array') return { ...field, default: said.map(value => 'type' in field.items && field.items.type !== 'string' ? Number(value) : value) } as InputField;
  if (field.type === 'boolean') return { ...field, default: first === undefined || !/^(?:\$?false|0|no)$/i.test(first) };
  if (field.type === 'string') return first === undefined || field.format === 'secret' || field.enum && !field.enum.includes(first) ? field : { ...field, default: first };
  return first === undefined || !Number.isFinite(Number(first)) ? field : { ...field, default: Number(first) };
}

/** A word that belongs to no option. `behind`: an option nobody has read stands right before it. */
interface Loose { word: string; behind: boolean }

/**
 * Hands the words without an option to the fields that have none, by their order. Where there are more words than fields,
 * those behind an unknown option are its values, and what is still left gets fields of its own: put anywhere else, a
 * script would take the second word for the first.
 */
function placed(places: string[], isList: (input: string) => boolean, all: Loose[]): { said: Map<string, string[]>; more: string[]; taken: Set<Loose> } {
  const list = places.findIndex(isList), said = new Map<string, string[]>();
  let loose = all;
  if (list < 0) for (const one of all.filter(({ behind }) => behind)) if (loose.length > places.length) loose = loose.filter(other => other !== one);
  const words = loose.map(({ word }) => word), last = list < 0 ? 0 : Math.max(0, Math.min(places.length - 1 - list, words.length - list - 1));
  for (const [at, input] of places.entries()) {
    const own = list < 0 || at < list ? words.slice(at, at + 1) : at === list ? words.slice(list, words.length - last) : words.slice(words.length - last).slice(at - list - 1, at - list);
    if (own.length) said.set(input, own);
  }
  return { said, more: list < 0 ? words.slice(places.length) : [], taken: new Set(loose) };
}

/** The words somebody starts it with become what the form begins with; what no field takes stays as it is. `wanted`: what was read in the script, with the other names of its options. */
export function prefilled({ inputs, args }: Form, words: string[], wanted: Wanted[] = []): Form & { given: string[] } {
  if (!words.length) return { inputs, args, given: [] };
  const properties = { ...inputs.properties }, options = new Options(args, wanted, input => properties[input].type === 'boolean'), said = new Map<string, string[]>(), rest: Loose[] = [], loose: Loose[] = [];
  const each = new Set(args.flatMap(arg => typeof arg === 'object' && arg.each ? [arg.input] : []));
  for (let at = 0, behind = false; at < words.length; at++) {
    const named = isFlag(words[at]) ? options.in(words[at]) : undefined;
    if (!named) { const one = { word: words[at], behind }; rest.push(one); if (!isFlag(one.word)) loose.push(one); behind = isFlag(one.word); continue; }
    behind = false;
    for (const { input, tied } of named) {
      const { type } = properties[input], own = tied === undefined ? [] : [tied];
      // A list goes on until the next option, but for one that is said once for each value.
      if (type !== 'boolean' && tied === undefined) while (at + 1 < words.length && !isFlag(words[at + 1]) && (!own.length || type === 'array' && !each.has(input))) own.push(words[++at]);
      said.set(input, [...(type === 'array' ? said.get(input) ?? [] : []), ...own]);
    }
  }
  const places = args.flatMap(arg => typeof arg === 'object' && !arg.flag ? [arg.input] : []), found = places.length ? placed(places, input => properties[input].type === 'array', loose) : undefined;
  for (const [input, own] of found?.said ?? []) said.set(input, own);
  const more = (found?.more ?? []).map((word, i): Exclude<ProgramArg, string> => { let n = places.length + 1 + i; while (properties[`arg${n}`]) n++; properties[`arg${n}`] = { type: 'string' }; said.set(`arg${n}`, [word]); return { input: `arg${n}` }; });
  for (const [input, own] of said) properties[input] = begun(properties[input], own);
  const last = args.findLastIndex(arg => typeof arg === 'object' && !arg.flag), all = [...args.slice(0, last + 1), ...more, ...args.slice(last + 1)], isSecret = (field: InputField) => field.type === 'string' && field.format === 'secret';
  return {
    inputs: { ...inputs, properties, ...(inputs.order ? { order: [...inputs.order, ...more.map(({ input }) => input)] } : {}) }, args: [...rest.filter(one => !found?.taken.has(one)).map(({ word }) => word), ...all],
    given: all.flatMap(arg => typeof arg === 'object' && said.has(arg.input) ? [...(arg.flag ? [arg.flag] : []), ...(isSecret(properties[arg.input]) ? [] : said.get(arg.input)!)] : [])
  };
}
