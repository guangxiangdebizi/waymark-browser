import { providerNamed, providerOfVariables } from '../providers.js';
import { partOf, type Raw } from './fields.js';
import { addressIn, bare, isAlias, keyIn, keysIn, modelIn, protocolIn } from './values.js';

/** Settings kept in variables, in every way they are written down: shells, `.env`, Docker, the calls of a program. */

export type Variables = Map<string, string>;

const VALUE = String.raw`("[^"\n]{0,4000}"|'[^'\n]{0,4000}'|[^\s"'${'`'}#&|)]{1,4000})`;
const SHAPES: readonly RegExp[] = [
  // A space and no sign: setx, launchctl setenv, set -gx of fish.
  new RegExp(String.raw`(?:\bsetx(?:\.exe)?(?:\s+/m)?|\bsetenv|\bset\s+-[A-Za-z]+)\s+["']?([A-Za-z][A-Za-z0-9_]*)["']?\s+${VALUE}`, 'g'),
  new RegExp(String.raw`SetEnvironmentVariable\(\s*["']([A-Za-z][A-Za-z0-9_]*)["']\s*,\s*${VALUE}`, 'g'),
  // The rest has a sign, and the name is in capitals: `export N=v`, `$env:N = "v"`, `N: v`, `"N": "v"`, `os.environ["N"] = "v"`.
  new RegExp(String.raw`(?<![\w.$/-])(?:\$env:)?["']?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)["']?\]?[ \t]*[=:：][ \t]*${VALUE}`, 'g')
];

export function variablesIn(text: string): Variables {
  const out: Variables = new Map(), inComments: Variables = new Map();
  for (const shape of SHAPES) for (const { 1: name, 2: value, index } of text.matchAll(shape)) {
    const clean = value.replace(/^(["'])(.*)\1$/, '$2').trim();
    const into = /^\s*(?:#|\/\/|::|rem\b)/i.test(text.slice(text.lastIndexOf('\n', index) + 1, index)) ? inComments : out;
    if (clean && !into.has(name.toUpperCase())) into.set(name.toUpperCase(), clean);
  }
  // A line that is commented out is an example, and counts where there is no other.
  for (const [name, value] of inComments) if (!out.has(name)) out.set(name, value);
  return out;
}

/** The names an object of a file has, if they are names of variables: `env` of Claude Code, the login file of Codex. */
export function variablesOf(node: unknown): Variables | undefined {
  const rows: [string, unknown][] = Array.isArray(node)
    ? node.flatMap(row => row && typeof row === 'object' && typeof (row as { name?: unknown }).name === 'string' ? [[(row as { name: string }).name, (row as { value?: unknown }).value] as [string, unknown]] : [])
    : node && typeof node === 'object' ? Object.entries(node) : [];
  const known = rows.filter((row): row is [string, string] => /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(row[0]) && typeof row[1] === 'string' && !!row[1].trim());
  return known.length ? new Map(known) : undefined;
}

/** `Name: Value`, one for each line, as ANTHROPIC_CUSTOM_HEADERS has them. */
function headersIn(text: string | undefined): Record<string, string> | undefined {
  const rows = (text ?? '').split(/\n|\\n/).map(line => /^\s*([\w-]+)\s*:\s*(.+?)\s*$/.exec(line)).filter(row => row !== null).map(row => [row[1].toLowerCase(), row[2]]);
  return rows.length ? Object.fromEntries(rows) as Record<string, string> : undefined;
}

/** `sonnet` is a word of Claude Code for whatever another variable names. */
export const modelBehind = (model: string | undefined, all: Variables | undefined): string | undefined =>
  isAlias(model) ? all?.get(`ANTHROPIC_DEFAULT_${model.replace(/\[1m\]/i, '').trim().toUpperCase()}_MODEL`) : model;

interface Group { start: string; keys: string[]; addresses: string[]; model?: string }

/**
 * What the variables say about providers. A whole `.env` has the secrets of many things in it, so only what names a
 * provider, or has an address beside its key, is taken; `alone` lets one of an unknown name through.
 */
export function fromVariables(all: Variables, from: Raw['from'], alone = false): Raw[] {
  const groups = new Map<string, Group>();
  const priority = (name: string) => name.endsWith('_AUTH_TOKEN') ? 0 : name.endsWith('_API_KEY') ? 1 : 2;
  for (const [name, value] of [...all].sort(([a], [b]) => priority(a) - priority(b))) {
    const found = partOf(name);
    if (!found) continue;
    const id = providerOfVariables(found.start)?.id ?? found.start;
    const group = groups.get(id) ?? groups.set(id, { start: found.start, keys: [], addresses: [] }).get(id)!;
    const many = /S$/.test(name) ? value.split(';') : [value];
    if (found.part === 'key') group.keys.push(...many.filter(one => bare(one)));
    else if (found.part === 'address') group.addresses.push(...many.filter(one => addressIn(one)));
    else group.model ??= value;
  }
  const nameless = groups.get('');
  const raws: Raw[] = [];
  for (const [id, group] of groups) {
    const known = providerNamed(id) !== undefined || providerOfVariables(group.start) !== undefined;
    if (!known && id !== '' && !(group.keys.length && group.addresses.length) && !alone && !/(?:^|_)(?:LLM|AI|GPT|CHAT|MODEL)(?:_|$)/.test(group.start)) continue;
    const model = modelIn(modelBehind(group.model, all));
    const lists = group.keys.length > 1 && group.keys.length === group.addresses.length;
    for (let i = 0; i < (lists ? group.keys.length : 1); i++) {
      const key = group.keys[i] ? keyIn(keysIn(group.keys[i])[0]) : undefined;
      const address = addressIn(group.addresses[i]);
      if (!key && !address && !model) continue;
      const speaks = address?.api ?? (/^(?:ANTHROPIC|CLAUDE)$/.test(group.start) ? 'anthropic' : /GEMINI|^GOOGLE$/.test(group.start) ? 'gemini' : protocolIn(all.get(`${group.start}_WIRE_API`)));
      raws.push({ from, word: group.start || undefined, address: address?.url, exact: address?.exact, api: speaks, model: model ?? address?.model, ...key,
        headers: group.start === 'ANTHROPIC' ? headersIn(all.get('ANTHROPIC_CUSTOM_HEADERS')) : undefined });
    }
  }
  // `API_KEY` and `BASE_URL` without a name in front belong to the one that lacks them.
  const other = nameless && raws.find(raw => raw.word && (!raw.address || !raw.key));
  if (other && raws.length === 2) {
    const own = raws.find(raw => !raw.word)!;
    return [{ ...own, ...Object.fromEntries(Object.entries(other).filter(([, value]) => value !== undefined)) } as Raw];
  }
  return raws;
}
