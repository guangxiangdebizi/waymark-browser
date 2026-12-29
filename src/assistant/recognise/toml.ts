/**
 * Reads the TOML of settings people paste: tables, strings, lists, inline tables. A line it does not know is passed over
 * instead of refused, because what is pasted is often a file with a sentence in front of it or a second file behind it.
 */
export type Table = { [name: string]: unknown };

const NAME = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*/;
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };
const plain = (text: string) => text.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(.))/g, (_all, short, long, sign) =>
  short || long ? String.fromCodePoint(Math.min(parseInt(short ?? long, 16), 0x10ffff)) : ESCAPES[sign] ?? sign);

/** `a."b c".d` and where the text goes on after it. */
function path(text: string): { names: string[]; rest: string } | undefined {
  const names: string[] = [];
  for (let rest = text.trimStart(); ;) {
    const found = NAME.exec(rest);
    if (!found) return undefined;
    names.push(found[1] !== undefined ? plain(found[1]) : found[2] ?? found[3]);
    rest = rest.slice(found[0].length);
    if (!rest.startsWith('.')) return { names, rest };
    rest = rest.slice(1).trimStart();
  }
}

/** Without a prototype, so that a pasted `__proto__` is a name like any other. */
const table = (): Table => Object.create(null) as Table;

/** A table by its path; the last one of a list of tables stands for the list. */
function tableAt(root: Table, names: readonly string[]): Table | undefined {
  let at = root;
  for (const name of names) {
    let next = at[name] ?? (at[name] = table());
    if (Array.isArray(next)) next = next.at(-1);
    if (typeof next !== 'object' || next === null) return undefined;
    at = next as Table;
  }
  return at;
}

const space = (text: string) => text.replace(/^(?:\s|#[^\n]*(?:\n|$))+/, '');

function value(text: string, depth = 0): { value: unknown; rest: string } | undefined {
  const long = /^("""|''')\r?\n?([\s\S]*?)\1/.exec(text);
  if (long) return { value: long[1] === '"""' ? plain(long[2].replace(/\\\r?\n\s*/g, '')) : long[2], rest: text.slice(long[0].length) };
  const short = /^(?:"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')/.exec(text);
  if (short) return { value: short[1] !== undefined ? plain(short[1]) : short[2], rest: text.slice(short[0].length) };
  if (depth < 20 && text[0] === '[') return list(text, depth);
  if (depth < 20 && text[0] === '{') return inline(text, depth);
  const word = /^[^\s,\]}#]+/.exec(text)?.[0];
  if (!word) return undefined;
  const number = Number(word.replaceAll('_', ''));
  return { value: word === 'true' ? true : word === 'false' ? false : Number.isNaN(number) ? word : number, rest: text.slice(word.length) };
}

function list(text: string, depth: number) {
  const out: unknown[] = [];
  for (let rest = space(text.slice(1)); ;) {
    if (rest[0] === ']') return { value: out, rest: rest.slice(1) };
    const item = value(rest, depth + 1);
    if (!item) return undefined;
    out.push(item.value);
    rest = space(item.rest);
    if (rest[0] === ',') rest = space(rest.slice(1)); else if (rest[0] !== ']') return undefined;
  }
}

function inline(text: string, depth: number) {
  const out = table();
  for (let rest = space(text.slice(1)); ;) {
    if (rest[0] === '}') return { value: out, rest: rest.slice(1) };
    const at = path(rest);
    const item = at && /^\s*=/.test(at.rest) ? value(space(at.rest.replace(/^\s*=/, '')), depth + 1) : undefined;
    const into = at && tableAt(out, at.names.slice(0, -1));
    if (!item || !into) return undefined;
    into[at.names.at(-1)!] = item.value;
    rest = space(item.rest);
    if (rest[0] === ',') rest = space(rest.slice(1)); else if (rest[0] !== '}') return undefined;
  }
}

export function readToml(text: string): Table {
  const root = table();
  let at: Table | undefined = root;
  for (let rest = text; rest; ) {
    const line = /^[^\n]*(?:\n|$)/.exec(rest)![0];
    const head = /^\s*(\[\[?)([^\n]+?)\]\]?\s*(?:#[^\n]*)?$/.exec(line.trimEnd());
    const names = head ? path(head[2]) : undefined;
    if (names && !names.rest.trim()) {
      at = tableAt(root, names.names.slice(0, head![1] === '[[' ? -1 : undefined));
      if (at && head![1] === '[[') {
        const name = names.names.at(-1)!;
        const rows: unknown[] = Array.isArray(at[name]) ? at[name] as unknown[] : (at[name] = []) as unknown[];
        rows.push(at = table());
      }
      rest = rest.slice(line.length);
      continue;
    }
    const name = path(line);
    const equals = name && /^\s*=[ \t]*/.exec(name.rest);
    const item = equals ? value(rest.slice(line.length - name.rest.length + equals[0].length)) : undefined;
    const into = item && at && tableAt(at, name!.names.slice(0, -1));
    if (into) into[name!.names.at(-1)!] = item!.value;
    rest = item ? item.rest.replace(/^[^\n]*(?:\n|$)/, '') : rest.slice(line.length);
  }
  return root;
}
