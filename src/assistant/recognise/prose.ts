import { providerAt, PROVIDERS } from '../providers.js';
import { fieldOf, type Field, type Raw } from './fields.js';
import { gather } from './files.js';
import { addressIn, bare, keyIn, keysIn, modelIn, protocolIn, VERSION, type Spoken } from './values.js';

/**
 * Everything that is no file: a command of curl, a few lines of Python, a table, a sentence, a key alone. What stands
 * in the text is put in a row, each with the word before it, and a second key or address begins the next provider.
 */

interface Item { at: number; field: Field; value: string; label?: string }

// No key and no address is as long as this; without an end a text of nothing but signs would be gone through again and again.
const VALUE = String.raw`(?:"([^"\n]{0,1000})"|'([^'\n]{0,1000})'|${'`([^`\\n]{0,1000})`'}|([^\s|"'${'`'}<>，。；（）\\]{1,1000}))`;
/** A word, a sign or a new line, and a value. Which words count is said in fields.ts. */
const LABELLED = new RegExp(String.raw`([A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff _.\-/]{0,40}?)["'${'`'}*\])）]*[ \t]*(?:=>|->|→|[:=：＝|\t]|(?:是|为|(?<=[a-z ])is)(?=[\s:：]*[\x21-\x7e])|\n)[ \t|:：*]*(?:Bearer[ \t]+)?${VALUE}`, 'g');
const ADDRESS = /\bhttps?(?::\/\/|%3A%2F%2F)[^\s"'`<>|，。；、（）\\]{1,1000}/gi;
/** `api.example.com/v1` without its beginning, and no name of a file. */
const HOST = /(?<![\w@.\/-])(?:localhost:\d+|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?|(?:[a-z0-9-]+\.)+(?!(?:json|toml|ya?ml|env|py|js|ts|md|txt|sh|ps1|exe)\b)[a-z]{2,10}(?::\d+)?)(?![\w-])(?:\/[\w./-]*)?/gi;
const KEY = /(?<![A-Za-z0-9_-])(?:(?:sk|cr|gsk|xai|hf|pplx|ark|tp|ak|rk)[-_][A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*|AIza[\w-]{30,}|AQ\.[\w-]{20,}|[0-9a-f]{32}\.[A-Za-z0-9]{8,})(?![A-Za-z0-9])/g;
const MASK = /(?<![A-Za-z0-9_-])(?:sk|cr|gsk|xai)[-_][A-Za-z0-9_-]{0,12}(?:\.{3}|…|\*{3,}|[●•]{3,})[A-Za-z0-9_-]*/;
/** Pages about a provider, and not the address it answers at. */
const PAGE = /^https?:\/\/(?:docs?|platform|console|www|github|help|bailian|cloud|dashboard|status|blog|community|t|x|discord|qm)\.|github\.com|\.(?:html?|md|png|svg|ico|json|pdf)(?:[?#]|$)|\/(?:docs?|keys|api[-_]?keys?|apikey|pricing|login|register|signup|settings|account|console|dashboard|token|panel)(?:[/?#]|$)/i;

const SPEAKS: readonly [RegExp, Spoken][] = [
  [/\bchat\.completions\b|ChatOpenAI|\/chat\/completions/, 'openai-chat'], [/\bmessages\.(?:create|stream)\b|\bimport anthropic\b|from anthropic\b|@anthropic-ai\/sdk|new Anthropic\(|anthropic-version/, 'anthropic'],
  [/\bresponses\.(?:create|stream)\b/, 'openai-responses'], [/google\.generativeai|google-?genai|generateContent/, 'gemini'], [/\bfrom openai\b|new OpenAI\(|['"]openai['"]/, 'openai-chat']
];

/** The longest end of what stands before a value that is a word for one of the fields: "this is my API key". */
function fieldBefore(label: string): Field | undefined {
  // Names of variables are read elsewhere, where the names of other secrets are known.
  if (/[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(label)) return undefined;
  for (let i = 0; i < label.length; i++) {
    if (i && /[A-Za-z0-9]/.test(label[i - 1]) && /[A-Za-z0-9]/.test(label[i])) continue;
    const field = fieldOf(label.slice(i));
    if (field) return field;
  }
  return undefined;
}

/** A person pastes a handful of providers; a page of a manual has a few dozen addresses. */
const MANY = 200;

function itemsIn(text: string): Item[] {
  const items: Item[] = [];
  const add = (item: Item) => { if (!items.some(one => one.field === item.field && one.at < item.at + item.value.length && item.at < one.at + one.value.length)) items.push(item); };
  // A new line may only stand between a word and its value when the word has the line to itself.
  LABELLED.lastIndex = 0;
  for (let found = LABELLED.exec(text); found && items.length < MANY; found = LABELLED.exec(text)) {
    const value = found[2] ?? found[3] ?? found[4] ?? found[5];
    const at = found.index + found[0].lastIndexOf(value);
    const field = fieldBefore(found[1].trimEnd());
    if (!field || !value) { LABELLED.lastIndex = found.index + found[1].length; continue; }
    add({ at, field, value: field === 'model' || field === 'models' ? /^[^\n|，。；]*/.exec(text.slice(at))![0].replace(/[（(][^（）()]*[）)]?/g, ' ').replace(/["'`)].*$/, '') : value, label: found[1] });
    LABELLED.lastIndex = Math.max(at, found.index + 1);
  }
  for (const found of text.matchAll(ADDRESS)) if (items.length < 2 * MANY) add({ at: found.index, field: 'address', value: found[0] });
  for (const found of text.matchAll(KEY)) if (items.length < 3 * MANY) add({ at: found.index, field: 'key', value: found[0] });
  // "模型 example-chat" has no sign between the two; the name of a model has a number or a line in it.
  if (!items.some(({ field }) => field === 'model')) for (const found of text.matchAll(/(?:模型(?:名称?|ID)?|\bmodel)[ \t]+(?=[\w./:-]*[-\d/])([a-z][\w./:-]*)/gi)) items.push({ at: found.index, field: 'model', value: found[1] });
  // `my key<tab>sk-…`: what a panel copies when several keys are chosen.
  for (const found of text.matchAll(/^(?![ \t|])([^\n\t:：=]{1,40}?)(?:\t| {2,})(?=(?:sk|cr)[-_]\S{16,}\s*$)/gm)) if (!fieldOf(found[1])) items.push({ at: found.index, field: 'name', value: found[1] });
  return items.sort((a, b) => a.at - b.at);
}

/** "Replace https://api.openai.com by https://…": the first of the two is only there to be replaced. */
const REPLACED = /(https?:\/\/[^\s"'`，]{1,300})[^\n]{0,20}?(?:替换为|替换成|改为|改成|换成|换为|\b(?:with|by|to)\b)[\s：:]{0,5}(?=https?:\/\/)/gi;

/** The one provider a text speaks of. OpenAI is no answer: it is the name of a protocol as well. */
function spokenOf(text: string, pages: readonly string[]): string | undefined {
  const byPage = pages.map(providerAt).find(Boolean);
  if (byPage) return byPage.id;
  const plain = text.replace(ADDRESS, ' ').toLowerCase();
  const named = PROVIDERS.filter(one => one.id !== 'openai' && [one.id, one.name.toLowerCase(), ...one.words ?? []].some(word => /^[\x00-\x7f]+$/.test(word) ? new RegExp(`(?<![a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(plain) : plain.includes(word)));
  return named.length === 1 || new Set(named.map(one => one.id.replace(/-\w+$/, ''))).size === 1 ? named[0]?.id : undefined;
}

/** A table with the words in its first row and a provider in each other one. */
function tableIn(text: string): Raw[] {
  const cells = (line: string) => line.replace(/^\s*\||\|\s*$/g, '').split(/\||\t/).map(bare);
  const lines = text.split('\n').slice(0, 1000);
  const head = lines.findIndex(line => /[|\t]/.test(line) && new Set(cells(line).map(fieldOf).filter(Boolean)).size > 1);
  if (head < 0) return [];
  const names = cells(lines[head]);
  const rows = lines.slice(head + 1).filter(line => /[|\t]/.test(line) && !/^[\s|:-]+$/.test(line));
  return rows.map(line => gather(Object.fromEntries(cells(line).map((cell, i) => [names[i] ?? '', cell])), { from: 'text' })).filter(raw => raw.address || raw.key);
}

/** Where a program takes the key from its surroundings, only the name is said. */
const SURROUNDINGS = /(?:os\.environ(?:\.get)?|os\.getenv|process\.env)\s*[[(]\s*["'](\w+)["'][^\])\n]*[\])]/g;

export function fromProse(all: string): Raw[] {
  // 地址【https://…】, 【API Key】sk-…, https://…----sk-…: how a seller writes them in a message.
  const text = all.replace(SURROUNDINGS, '${$1}').replace(/([^\s：:【】])【([^【】\n]{0,2000})】/g, '$1: $2 ').replace(/【([^【】\n]{0,2000})】[ \t]*[:：]?/g, '\n$1: ').replace(/-{4,}/g, ' ');
  const table = tableIn(text);
  if (table.length) return table;
  const from = /\bcurl\b/.test(text) ? 'curl' : SPEAKS.some(([look]) => look.test(text)) || /\bos\.(?:environ|getenv)|process\.env/.test(all) ? 'code' : 'text';
  const replaced = new Set([...text.matchAll(REPLACED)].map(([, address]) => address));
  const items = itemsIn(text);
  const addresses = items.filter(({ field, value }) => field === 'address' && !replaced.has(value));
  if (!addresses.length && (items.some(({ field }) => field === 'key') || !/\s/.test(text.trim()))) for (const found of text.matchAll(HOST)) if (addressIn(found[0]) && !items.some(({ at, value }) => at <= found.index && found.index < at + value.length)) { addresses.push({ at: found.index, field: 'address', value: found[0] }); items.push(addresses.at(-1)!); }
  items.sort((a, b) => a.at - b.at);
  const pages = addresses.filter(({ value }) => PAGE.test(value) && !VERSION.test(value));
  const strange = pages.filter(({ value }) => !providerAt(value) && /^https?:\/\/[^/]+\/?$/.test(value));
  const answering = addresses.length > pages.length ? addresses.filter(one => !pages.includes(one)) : strange;
  const word = spokenOf(text, pages.map(({ value }) => value));
  const groups: Raw[] = [{ from }];
  const next = () => { groups.push({ from }); return groups.at(-1)!; };
  for (const item of items) {
    let open = groups.at(-1)!;
    if (item.field === 'address') {
      if (!answering.includes(item)) continue;
      const found = addressIn(item.value);
      if (!found || found.url === open.address) continue;
      if (open.address) open = next();
      Object.assign(open, { address: found.url, exact: found.exact }, found.api && { api: found.api }, found.model && { model: found.model }, found.key && { key: found.key });
    } else if (item.field === 'key') {
      for (const one of keysIn(item.value).slice(0, 20)) {
        const found = keyIn(one);
        if (!found || ('key' in found ? found.key === open.key : open.key)) continue;
        if (open.key || (open.reference && 'reference' in found && found.reference !== open.reference)) open = next();
        Object.assign(open, found);
        if ('key' in found) delete open.masked;
      }
    } else if (item.field === 'model' || item.field === 'models') {
      const names = item.value.split(/[\s,，、;；/|](?=[\w.-]*[a-z])/i).length > 1 && !/^[\w.-]+\/[\w.:-]+$/.test(item.value) ? item.value.split(/[\s,，、;；|]+/) : [item.value];
      const models = names.map(modelIn).filter(name => name !== undefined);
      if (item.field === 'model' && models[0]) open.model ??= models[0];
      if (models.length > 1 || item.field === 'models') open.models = [...open.models ?? [], ...models];
    } else if (item.field === 'name') {
      if (open.key || (open.address && open.name)) open = next();
      if (!fieldOf(item.value)) open.name ??= bare(item.value);
    } else if (item.field === 'api') open.api ??= protocolIn(item.value);
  }
  const speaks = SPEAKS.find(([look]) => look.test(text))?.[1];
  const found = groups.filter(raw => raw.address || raw.key || raw.reference || raw.masked || raw.model);
  for (const raw of found) { raw.api ??= speaks; if (!raw.address) raw.word ??= word; }
  if (!found.some(raw => raw.key) && MASK.test(text)) (found[0] ?? found[found.push({ from }) - 1]).masked = true;
  return found;
}

/** A text that is a key and nothing else, of whatever form: some sites let people choose their own. */
export function keyAlone(text: string): Raw | undefined {
  const one = bare(text);
  const found = /^[\x21-\x7e]{16,400}$/.test(one) && !/[/:=]/.test(one) && /\d/.test(one) ? keyIn(one, false) : undefined;
  return found && 'key' in found ? { from: 'key', key: found.key } : undefined;
}
