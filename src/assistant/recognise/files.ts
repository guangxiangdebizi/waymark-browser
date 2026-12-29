import { parse, type ParseError } from 'jsonc-parser';
import { parse as parseYaml } from 'yaml';
import { providerNamed } from '../providers.js';
import { fieldOf, plainName, type Raw, type Source } from './fields.js';
import { readToml } from './toml.js';
import { addressIn, bare, keyIn, keysIn, modelIn, protocolIn } from './values.js';
import { fromVariables, modelBehind, variablesOf } from './variables.js';

/**
 * Settings files of other programs. One reader for all of them: it walks through what is in the file and takes every
 * place with an address or a key, whatever the program calls them (fields.ts). So a program nobody thought of works too.
 */

type Node = { [name: string]: unknown };
export interface Piece { value: unknown; from: Source }
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined;

/** The end of an object that begins here, by its brackets. */
function endOf(all: string, start: number): number {
  let depth = 0;
  for (let i = start; i < all.length; i++) {
    const sign = all[i];
    if (sign === '"') { for (i++; i < all.length && all[i] !== '"' && all[i] !== '\n'; i++) if (all[i] === '\\') i++; }
    else if (sign === '{' || sign === '[') depth++;
    else if ((sign === '}' || sign === ']') && --depth === 0) return i + 1;
  }
  return -1;
}

/** So many brackets are tried as the beginning of an object: a long text full of them would take for ever. */
const TRIES = 300;

/** The objects written out in a text, and what is left of it. Comments and a comma too many are allowed. */
export function objectsIn(all: string): { pieces: Piece[]; rest: string } {
  const pieces: Piece[] = [];
  let rest = '', from = 0;
  for (let i = all.indexOf('{'), tries = 0; i >= 0 && tries < TRIES; i = all.indexOf('{', i), tries++) {
    const end = endOf(all, i);
    const errors: ParseError[] = [];
    const value: unknown = end > 0 ? parse(all.slice(i, end), errors, { allowTrailingComma: true }) : undefined;
    if (!isNode(value) || errors.length || !Object.keys(value).length) { i++; continue; }
    pieces.push({ value, from: 'json' });
    rest += `${all.slice(from, i)}\n`;
    from = i = end;
  }
  return { pieces, rest: rest + all.slice(from) };
}

/** What is left may be TOML or YAML as a whole. */
export function fileIn(all: string): Piece | undefined {
  const code = /^\s*(?:import|from|const|let|var|curl)\s/m.test(all);
  if (!code && (/^\s*\[\[?[\w."' -]+\]\]?\s*(?:#.*)?$/m.test(all) || /^[a-z][\w-]*[ \t]*=[ \t]*(?:"[^"\n]*"|'[^'\n]*')[ \t]*(?:#.*)?$/m.test(all))) return { value: readToml(all), from: 'toml' };
  if (code || !/^\s*(?:- )?[\w"'-]+:(?:\s|$)/m.test(all)) return undefined;
  try {
    const value: unknown = parseYaml(all, { strict: false, uniqueKeys: false, logLevel: 'silent', maxAliasCount: 0 });
    return isNode(value) || Array.isArray(value) ? { value, from: /^[a-z][\w-]*:/m.test(all) ? 'yaml' : 'text' } : undefined;
  } catch { return undefined; }
}

/** Parts that only group what belongs to the object around them. */
const HOLDERS = new Set(['settings', 'options', 'litellmparams', 'auth', 'params']);
/** Tables of a program for which the protocol goes without saying. */
const CODEX = 'model_providers', ZED = /^(?:openai|anthropic)_compatible$/;

function modelsIn(value: unknown): string[] {
  const names = typeof value === 'string' ? value.split(/[\s,，、;；]+/)
    : Array.isArray(value) ? value.map(one => isNode(one) ? one.modelId ?? one.id ?? one.model ?? one.name : one)
      : isNode(value) ? Object.entries(value).map(([name, one]) => isNode(one) ? one.modelID ?? one.id ?? one.model ?? name : name) : [];
  return names.map(modelIn).filter(name => name !== undefined);
}

function headersIn(value: unknown): Record<string, string> {
  return isNode(value) ? Object.fromEntries(Object.entries(value).filter((row): row is [string, string] => typeof row[1] === 'string').map(([name, one]) => [name.toLowerCase(), one])) : {};
}

/** What the fields of one object say. Later ones do not take the place of earlier ones. */
export function gather(node: Node, raw: Raw): Raw {
  for (const [name, value] of Object.entries(node)) {
    const field = fieldOf(name);
    if (field === 'models') raw.models ??= modelsIn(value);
    else if (field === 'headers') raw.headers = { ...headersIn(value), ...raw.headers };
    else if (typeof value !== 'string') continue;
    else if (field === 'address') {
      const found = addressIn(value.split(/[,\s]+/)[0]);
      if (found && !raw.address) Object.assign(raw, { address: found.url, exact: found.exact }, found.api && { api: found.api }, found.model && { model: found.model }, found.key && { key: found.key });
    } else if (field === 'key' && !raw.key) Object.assign(raw, keyIn(/[,，\n]/.test(value) ? keysIn(value)[0] : value));
    else if (field === 'reference') raw.reference ??= bare(value);
    else if (field === 'model') raw.model ??= modelIn(value);
    else if (field === 'api') { raw.api ??= protocolIn(value); if (providerNamed(value)) raw.word ??= value; }
    else if (field === 'name') raw.name ??= value.trim();
    else if (plainName(name) === 'id' && providerNamed(value)) raw.word ??= value;
  }
  return raw;
}

/** LiteLLM and Aider write the protocol in front of the model: `openai/<name>`. Elsewhere such a name is the real one. */
function withoutProtocol(raw: Raw): void {
  const found = /^(openai|anthropic|gemini)\/(.+)$/.exec(raw.model ?? '');
  if (found) { raw.model = found[2]; raw.api ??= protocolIn(found[1]); }
}

function walk(node: unknown, at: string[], from: Source, out: Raw[]): void {
  if (at.length > 12) return;
  const variables = variablesOf(node);
  if (variables) out.push(...fromVariables(variables, from, true).map(raw => ({ ...raw, at })));
  if (Array.isArray(node)) { for (const one of node) walk(one, at, from, out); return; }
  if (!isNode(node) || node.tokenSource === 'oauth' || node.type === 'oauth') return;
  const raw: Raw = { from, at };
  // LiteLLM has the name others use for a model outside, and the real one inside.
  if (isNode(node.litellm_params)) withoutProtocol(gather(node.litellm_params, raw));
  gather(node, raw);
  for (const [name, value] of Object.entries(node)) if (isNode(value) && HOLDERS.has(plainName(name)) && !variablesOf(value)) gather(value, raw);
  if (Object.keys(node).some(name => /^openai-api-/.test(name))) withoutProtocol(raw);
  const table = at.at(-1), above = at.at(-2);
  if (above === CODEX || at[0] === 'modelProviders') { raw.api ??= at[0] === 'modelProviders' ? protocolIn(table) : 'openai-responses'; raw.model ??= at[0] === 'modelProviders' ? modelIn(node.id) : undefined; }
  if (node.requires_openai_auth === true) raw.reference ??= 'OPENAI_API_KEY';
  if (above && ZED.test(above)) raw.reference ??= `${table!.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
  if (raw.address || raw.key || raw.reference || raw.masked) {
    raw.api ??= [table, above].map(protocolIn).find(Boolean);
    raw.word ??= [table, above].find(name => name && providerNamed(name));
    out.push(raw);
  } else if (raw.model && Array.isArray(node.messages)) out.push({ from, model: raw.model });
  for (const [name, value] of Object.entries(node)) {
    if (typeof value === 'object' && value !== null) { if (!(isNode(value) && HOLDERS.has(plainName(name)) && !variablesOf(value) && (raw.address || raw.key))) walk(value, [...at, name], from, out); }
    // CC Switch hands on a whole config.toml as one text.
    else if (name === 'config' && typeof value === 'string' && /=/.test(value)) out.push(...fromFile({ value: readToml(value), from: 'toml' }));
  }
}

/** A file with several providers names the one in use and its model at the top: that one comes first. */
function chosen(root: Node, raws: Raw[]): Raw[] {
  const part = (name: string) => isNode(root[name]) ? root[name] : {};
  let model = text(root['claudeCode.selectedModel']) ?? text(root.model) ?? text(root.default_model) ?? text(root.defaultModel) ?? text(part('models').default) ?? text(part('model').name);
  model = modelBehind(model, variablesOf(root.env));
  let table = text(root.model_provider) ?? text(root.lastUsedProvider) ?? text(part('providerProfiles').currentApiConfigName) ?? text(root.default_provider);
  const alias = model ? part('models')[model] : undefined;
  if (isNode(alias) && text(alias.model)) { table ??= text(alias.provider); model = text(alias.model); }
  const slash = model?.indexOf('/') ?? -1;
  if (!table && slash > 0 && raws.some(raw => raw.at?.at(-1) === model!.slice(0, slash))) { table = model!.slice(0, slash); model = model!.slice(slash + 1); }
  const first = raws.find(raw => table && raw.at?.includes(table)) ?? raws.find(raw => model && (raw.model === model || raw.models?.includes(model))) ?? (raws.length === 1 ? raws[0] : undefined);
  if (!first) return raws;
  return [{ ...first, model: first.model ?? modelIn(model) }, ...raws.filter(raw => raw !== first)];
}

export function fromFile({ value, from }: Piece): Raw[] {
  const out: Raw[] = [];
  walk(value, [], from, out);
  return isNode(value) ? chosen(value, out) : out;
}
