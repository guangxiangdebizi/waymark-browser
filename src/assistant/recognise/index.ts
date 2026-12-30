import { addressFor, provider, providerAt, providerNamed, providerOfVariables, providersOfKey, wholeKey, type Provider } from '../providers.js';
import type { ModelApi } from '../types.js';
import type { Raw, Source } from './fields.js';
import { fileIn, fromFile, objectsIn } from './files.js';
import { linksIn } from './links.js';
import { fromProse, keyAlone } from './prose.js';
import { keyIn, mended, tidy, VERSION } from './values.js';
import { fromVariables, variablesIn, type Variables } from './variables.js';

/**
 * Turns whatever a provider gave a person into settings: variables, a command, a settings file, an import link, a
 * table, a sentence, a key alone. It only reads. Nothing in the text is run, opened or fetched.
 */

export type Missing = 'key' | 'baseUrl' | 'model' | 'api';
export interface Found {
  /** `other` for an address that is in no table. */
  provider: string;
  name: string;
  api: ModelApi;
  baseUrl: string | null;
  model: string | null;
  models: string[];
  key: string | null;
  headers: Record<string, string>;
  from: Source;
  /** False when something was guessed: the protocol of an unknown address, or whose key it is. */
  sure: boolean;
  /** What only the person can give. A model is asked for only where the provider has no list of them. */
  missing: Missing[];
  /** The text says under which name the key is kept, and not the key. */
  keyName?: string;
  /** What was copied is what a page shows of the key: `sk-ab…yz`. */
  masked?: true;
  /** Those it could be from. */
  between: Provider[];
}

/** So much is read of a paste; settings are a few lines, and the readers go through the text many times. */
const LONGEST = 100_000;
const OWN_HEADERS = /^(?:authorization|x-api-key|api-key|x-goog-api-key|content-type|content-length|accept(?:-.*)?|user-agent|host|connection|cookie|origin|referer|anthropic-version|sec-.*)$/;

const same = (a?: string, b?: string) => a?.replace(/\/v\d+\w*$/, '') === b?.replace(/\/v\d+\w*$/, '');
const filled = (raw: Raw) => Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)) as unknown as Raw;
const merged = (first: Raw, second: Raw): Raw => ({ ...second, ...filled(first), headers: { ...second.headers, ...first.headers }, models: [...new Set([...first.models ?? [], ...second.models ?? []])] });

/** The key itself, where a file has only the name it is kept under and the text has the rest. */
function withKey(raw: Raw, variables: Variables): Raw {
  const kept = !raw.key && raw.reference ? keyIn(variables.get(raw.reference)) : undefined;
  return kept && 'key' in kept ? { ...raw, key: kept.key } : raw;
}

/** The same key read twice, an address in one file and its key in another: what belongs together becomes one. */
function together(all: Raw[]): Raw[] {
  let raws = all;
  const join = (fits: (a: Raw, b: Raw) => boolean) => {
    const out: Raw[] = [];
    for (const raw of raws) {
      const i = out.findIndex(one => fits(one, raw));
      if (i < 0) out.push(raw); else out[i] = merged(out[i], raw);
    }
    raws = out;
  };
  join((a, b) => !!a.key && a.key === b.key && (!a.address || !b.address || same(a.address, b.address)) && (!a.api || !b.api || a.api === b.api || !a.address || !b.address));
  join((a, b) => !!a.address && same(a.address, b.address) && (!a.key || !b.key) && (!a.api || !b.api || a.api === b.api));
  const models = raws.filter(raw => !raw.address && !raw.key && !raw.reference && !raw.masked);
  raws = raws.filter(raw => !models.includes(raw));
  const keys = raws.filter(raw => raw.key && !raw.address), addresses = raws.filter(raw => raw.address && !raw.key), whole = raws.filter(raw => raw.key && raw.address);
  // Parts are put together only when it is clear which belong together: one address for all keys, or one key for all addresses.
  if (keys.length && addresses.length && (keys.length === 1 || addresses.length === 1)) raws = [...whole, ...addresses.flatMap(address => keys.map(key => merged(address, key)))];
  // "Address for Claude, address for the rest, key": the one key is for all of them.
  else if (whole.length === 1 && !keys.length) raws = raws.filter(raw => !addresses.includes(raw) || raw.reference || raw.from === 'text').map(raw => raw.key || raw.reference ? raw : { ...raw, key: whole[0].key });
  else if (whole.length) raws = [...whole, ...keys, ...addresses.filter(raw => raw.reference)];
  for (const { model, models: more } of models) if (model && raws[0] && !raws[0].model) raws[0] = { ...raws[0], model, models: more };
  return raws;
}

/** The address with the version its requests need, as far as the text and the table tell. */
function settled(url: string, api: ModelApi, whose: Provider | undefined, exact?: boolean): string {
  if (api === 'anthropic') return url.replace(/\/v\d+$/, '');
  const { origin, pathname } = new URL(url);
  const own = whose?.openai && new URL(whose.openai).pathname.replace(/\/$/, '');
  if (exact || (pathname !== '/' && (VERSION.test(pathname) || !whose))) return url;
  return pathname === '/' ? origin + (own ?? '/v1') : url;
}

function whoseIs(raw: Raw): { one?: Provider; between: Provider[] } {
  if (raw.address) return { one: providerAt(raw.address), between: [] };
  const said = raw.word ? providerOfVariables(raw.word) ?? providerNamed(raw.word) : undefined;
  const byKey = raw.key ? providersOfKey(raw.key) : [];
  const certain = byKey.filter(one => one.keys?.test(raw.key!) || one.plans?.some(plan => plan.keys.test(raw.key!)));
  if (certain.length === 1) return { one: certain[0], between: [] };
  if (certain.length) return { one: said && certain.includes(said) ? said : undefined, between: certain };
  // OPENAI_API_KEY is the name everybody uses for everybody's key; other names say whose it is.
  if (said && !(said.id === 'openai' && byKey.length && !byKey.includes(said))) return { one: said, between: said.id === 'openai' && byKey.length > 1 ? byKey : [] };
  return { one: byKey.length === 1 ? byKey[0] : undefined, between: byKey };
}

/** Sites that resell models call themselves OpenAI in the files they give out: then the address is the better name. */
function nameOf({ name }: Raw, one: Provider | undefined, baseUrl: string | null): string {
  const known = name && providerNamed(name);
  return name && (!known || known === one) ? name.slice(0, 80) : one?.name ?? (baseUrl ? new URL(baseUrl).host : '');
}

function found(raw: Raw): Found {
  const { one, between } = whoseIs(raw);
  const guessed = !raw.api || raw.api === 'gemini';
  let api: ModelApi = raw.api === 'gemini' || !raw.api ? one?.api ?? 'openai-chat' : raw.api;
  // A key of OpenAI's own in a file for chat works there too, but its newest models call tools only the other way.
  if (one?.id === 'openai' && api === 'openai-chat') api = one.api;
  if (one && !addressFor(one, api, raw.key) && !raw.address) api = one.api;
  const google = one?.id === 'gemini';
  // A site that hands on Gemini in Google's own form has the form of OpenAI at the same host.
  const address = raw.api === 'gemini' ? raw.address?.replace(/\/v1(?:alpha|beta)$/, '') : raw.address;
  const baseUrl = address && !google ? settled(address, api, one, raw.exact) : one ? addressFor(one, api, raw.key) ?? null : null;
  const local = one?.region === 'local' || (!!baseUrl && /^https?:\/\/(?:localhost|127\.)/.test(baseUrl));
  const missing: Missing[] = [...!raw.key && !local ? ['key' as const] : [], ...!baseUrl ? ['baseUrl' as const] : [], ...!raw.model && one?.list === null ? ['model' as const] : []];
  return {
    provider: one?.id ?? 'other', name: nameOf(raw, one, baseUrl), api, baseUrl, model: raw.model ?? raw.models?.[0] ?? null, models: raw.models ?? [], key: raw.key ?? null,
    headers: Object.fromEntries(Object.entries(raw.headers ?? {}).filter(([name]) => !OWN_HEADERS.test(name))), from: raw.from,
    sure: !!baseUrl && between.length < 2 && (!!one || (!guessed && VERSION.test(`${baseUrl}/`)) || api === 'anthropic'), missing, between: between.length > 1 ? between : [],
    ...!raw.key && raw.reference && { keyName: raw.reference }, ...!raw.key && raw.masked && { masked: true as const }
  };
}

export function recognise(pasted: string): Found[] {
  const text = mended(tidy(pasted.slice(0, LONGEST)), wholeKey).replace(/[“”„＂]/g, '"').replace(/[‘’＇]/g, "'");
  const alone = keyAlone(text);
  if (alone && providersOfKey(alone.key!).length) return [found(alone)];
  const { raws: links, rest: withoutLinks } = linksIn(text);
  const { pieces, rest } = objectsIn(withoutLinks);
  const file = fileIn(rest);
  const variables = variablesIn(text);
  const raws = [...links, ...[...pieces, ...file ? [file] : []].flatMap(fromFile), ...fromVariables(variablesIn(rest), 'env')].map(raw => withKey(raw, variables));
  // A file that was read is not read again as a sentence, unless something is missing in it.
  if (!raws.some(raw => raw.address && raw.key)) raws.push(...fromProse(rest).map(raw => withKey(raw, variables)));
  if (!raws.some(raw => raw.key || raw.address)) raws.push(...fromVariables(variables, 'env', true), ...alone ? [alone] : []);
  return together(raws).map(found);
}

/** The same settings for the provider a person names. */
export function forProvider(one: Found, id: string): Found {
  const whose = provider(id);
  if (!whose || (whose.id === one.provider && one.baseUrl)) return { ...one, between: [], sure: true };
  const api = one.from === 'key' || !addressFor(whose, one.api, one.key ?? undefined) ? whose.api : one.api;
  const baseUrl = addressFor(whose, api, one.key ?? undefined) ?? null;
  return { ...one, provider: whose.id, name: whose.name, api, baseUrl, sure: true, between: [], missing: [...one.missing.filter(what => what === 'key'), ...!baseUrl ? ['baseUrl' as const] : [], ...!one.model && whose.list === null ? ['model' as const] : []] };
}

/** For an address nobody could be certain about: where else on the same host the same key may work. Never another host. */
export function otherWays(api: ModelApi, baseUrl: string): { api: ModelApi; baseUrl: string }[] {
  const root = baseUrl.replace(/\/v\d+$/, '');
  const ways: { api: ModelApi; baseUrl: string }[] = [{ api: 'openai-chat', baseUrl: `${root}/v1` }, { api: 'openai-chat', baseUrl: root }, { api: 'anthropic', baseUrl: root }, { api: 'openai-responses', baseUrl: `${root}/v1` }];
  return ways.filter(way => way.api !== api || way.baseUrl !== baseUrl);
}
