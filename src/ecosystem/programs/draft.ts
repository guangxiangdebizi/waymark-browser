import type { InputField, ProgramArg, ProgramRunner, RecipeInputs } from '../../core/plaza/recipe.js';

/**
 * A script on its way to become an automation (docs/mounting.md): what was recognised in it, what the form shows and a
 * person changes, and what is saved. Nothing here runs.
 */
export interface MountDraft {
  /** Of one that is there already and is being changed. */
  id?: string;
  name: string;
  description: string;
  /** A file that stays where it is and runs as it is then; or a text that is kept with the automation. */
  source: { path: string } | { file: string; content: string };
  with: ProgramRunner;
  /** Another Python, Node or shell than the usual one. */
  interpreter?: string;
  inputs: RecipeInputs;
  args: ProgramArg[];
  /** The words of its line that became first answers, without passwords. With the fixed ones among `args` they tell two automations of one script apart (#443). */
  given?: string[];
  /** What it can do that cannot be taken back, as its owner says. `draft`: nothing of that kind. */
  effect: 'draft' | 'publish' | 'delete' | 'pay';
  limitMinutes?: number;
  /** When it wants to run, in words. */
  when?: string;
  notes: MountNote[];
}
/** Something to know before it runs by itself. `code`: what a page says of it in its own words; `about` fills these in. */
export interface MountNote { code: MountNoteCode; about?: Record<string, string | number>; text: string }
export type MountNoteCode = 'NO_INTERPRETER' | 'PACKAGES_MISSING' | 'OTHER_PYTHON' | 'ASKS' | 'REPEATS' | 'COMMANDS' | 'MISTAKE' | 'NOT_READ' | 'THERE' | 'MODULES_ELSEWHERE';

/** One thing a script wants to be told, as whoever read the script puts it. */
export interface Wanted {
  name: string; type?: string; help?: string | null; flag?: string; /** The other names of that flag. */ also?: string[]; list?: boolean; each?: boolean;
  choices?: string[] | null; default?: string | number | boolean | Array<string | number> | null; required?: boolean; format?: 'secret' | 'file' | 'url' | 'multiline';
}

/** What a script wants to be told, or each of its commands by name (`run.py trends --day 3`). */
export interface Commanded { inputs: Wanted[]; about?: string; commands?: Record<string, Commanded> }

/** Words that name a password, wherever they stand in the name. */
const SECRET = /(?:^|_)(?:password|passwd|pwd|secret|token|api_?key|apikey|private_?key|cookie)s?(?:_|$)/i;
const text = (value: unknown, most: number): string | undefined => { const said = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''; return said ? said.length > most ? `${said.slice(0, most - 1)}…` : said : undefined; };

/** `--dry-run` is dry_run. A name that holds no letter a name may have gets one by its place. */
function nameOf(wanted: string, taken: ReadonlySet<string>, place: number): string {
  const base = wanted.replace(/^-+/, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^[^A-Za-z]+/, '').replace(/_+$/, '').slice(0, 36) || `arg${place + 1}`;
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
  return name;
}

/** A few words say better than its name what a field is; more of them stand below it. */
const TITLE = 24;

function fieldOf({ type = 'string', help, list, choices, default: usual, format }: Wanted, name: string, words: string): InputField {
  const about = text(help, 300), short = about !== undefined && about.length <= TITLE;
  const said = { ...(short ? { title: about.replace(/[.。:：]$/, '') } : words !== name ? { title: text(words, 80)! } : {}), ...(about && !short ? { description: about } : {}) }, secret = format ?? (SECRET.test(name) ? 'secret' as const : undefined);
  const number = type === 'integer' || type === 'number' ? type : undefined, values = choices?.length ? [...new Set(choices)] : undefined;
  if (list) {
    const items: Extract<InputField, { type: 'array' }>['items'] = values ? { type: 'string', enum: values } : number ? { type: number } : { type: 'string', ...(format === 'url' ? { format } : {}) };
    return { ...said, type: 'array', items, ...(Array.isArray(usual) && usual.length ? { default: number ? usual.map(Number) : usual.map(String) } : {}) };
  }
  if (type === 'boolean') return { ...said, type: 'boolean', ...(usual === true ? { default: true } : {}) };
  if (number && !values) return { ...said, type: number, ...(usual !== null && usual !== undefined && usual !== '' && Number.isFinite(Number(usual)) ? { default: Number(usual) } : {}) };
  const first = usual === null || usual === undefined || Array.isArray(usual) ? undefined : String(usual);
  return { ...said, type: 'string', ...(values ? { enum: values } : secret ? { format: secret } : {}), ...(first !== undefined && first.length <= 2000 && (!values || values.includes(first)) && !(secret === 'secret') ? { default: first } : {}) };
}

/** The form of what a script wants, and how each answer reaches it. */
export function formOf(wanted: Wanted[]): { inputs: RecipeInputs; args: ProgramArg[] } {
  const properties: Record<string, InputField> = {}, required: string[] = [], args: ProgramArg[] = [], taken = new Set<string>();
  for (const [place, item] of wanted.entries()) {
    const name = nameOf(item.name, taken, place), words = item.name.replace(/^-+/, '').replace(/[_-]+/g, ' ').trim();
    taken.add(name);
    properties[name] = fieldOf(item, name, words);
    if (item.required && item.type !== 'boolean') required.push(name);
    if (item.flag !== '') args.push({ input: name, ...(item.flag ? { flag: item.flag } : {}), ...(item.each ? { each: true } : {}) });
  }
  // An option that takes several words would take those without one that follow, too, so it goes last.
  const isLong = (arg: ProgramArg) => typeof arg === 'object' && Boolean(arg.flag) && !arg.each && properties[arg.input].type === 'array';
  return { inputs: { type: 'object', properties, required, order: Object.keys(properties) }, args: [...args.filter(arg => !isLong(arg)), ...args.filter(isLong)] };
}
