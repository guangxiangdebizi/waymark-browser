import { provider } from '../providers.js';
import { otherWays } from '../recognise/index.js';
import type { Ask, Connection, Fetch, ModelApi, Reason } from '../types.js';
import { askModel, type Patience } from './ask.js';
import { helpsFor, ModelError, notReached, problemOf, type Help } from './problems.js';
import { isNode, textOf, type Node } from './protocol.js';
import { within } from './stream.js';

/** What a provider says about its models, and whether a connection really works. */

/** `most`: the longest answer in tokens. `tools`: missing where the provider does not say. */
export interface ModelInfo { id: string; name?: string; context?: number; most?: number; tools?: boolean; created?: number }

const number = (...values: unknown[]): number | undefined => values.map(value => typeof value === 'string' ? Number(value) : value).find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
const words = (value: unknown): string[] => Array.isArray(value) ? value.map(one => textOf(one).toLowerCase()) : isNode(value) ? Object.entries(value).filter(([, on]) => on === true || isNode(on)).map(([name]) => name.toLowerCase()) : [];
const TOOLS = /^(?:tools?|tool_use|tool_call(?:s|ing)?|function[-_]?call(?:s|ing)?|trained_for_tool_use)$/;
/** Models for pictures, sound, search and other work: they are in the same lists and cannot hold a conversation. */
const NOT_FOR_TALK = /embed|rerank|whisper|(?:^|[-_/])(?:tts|asr|ocr|stt|clip|sd|wan|flux|sora|veo|imagen|aqa)(?:$|[-_/\d.])|speech|audio|voice|transcri|translat|image|dall-?e|video|moderation|guard|realtime|similarity|text-search|babbage|davinci|stable-diffusion|kolors|cogview|cogvideo|bge-|m3e|paraformer|cosyvoice|sambert|orpheus|seedream|seedance|lyria/i;

function forTalk(row: Node, id: string): boolean {
  const kinds = [row.type, row.domain, row.task_type, row.sub_type].flatMap(value => typeof value === 'string' ? [value.toLowerCase()] : words(value));
  const output = isNode(row.architecture) ? words(row.architecture.output_modalities) : words(row.output_modalities);
  const methods = words(row.supportedGenerationMethods);
  return row.active !== false && !/shutdown|retired/i.test(textOf(row.status)) && !(isNode(row.capabilities) && row.capabilities.completion_chat === false) && !kinds.some(kind => /embed|image|audio|video|rerank|3d|speech/.test(kind))
    && (!output.length || output.includes('text')) && (!methods.length || methods.includes('generatecontent')) && !NOT_FOR_TALK.test(id);
}

/** A list in any of the forms in use: OpenAI, Anthropic, Google, Alibaba, Ollama and LM Studio each have their own. */
export function modelsFrom(body: unknown): ModelInfo[] {
  const output = isNode(body) && isNode(body.output) ? body.output : undefined;
  const rows = Array.isArray(body) ? body : isNode(body) ? [body.data, body.models, output?.models].find(Array.isArray) ?? [] : [];
  const found = rows.filter(isNode).flatMap((row): ModelInfo[] => {
    const id = [row.id, row.key, row.model, row.name].map(textOf).find(Boolean)?.replace(/^models\//, '');
    if (!id || !forTalk(row, id)) return [];
    const [loaded] = Array.isArray(row.loaded_instances) ? row.loaded_instances.filter(isNode) : [];
    const inner = [row.model_info, row.token_limits, row.top_provider, row.limits, isNode(loaded?.config) ? loaded.config : undefined].filter(isNode);
    const context = number(...inner.map(one => one.context_length ?? one.context_window ?? one.max_input_tokens), row.context_window, row.context_length, row.max_context_length, row.inputTokenLimit, row.max_input_tokens, row.max_model_len);
    const can = [row.supported_parameters, row.capabilities, row.features].map(words);
    const tools = can.flat().some(word => TOOLS.test(word)) ? true : can.some(list => list.length) && (Array.isArray(row.supported_parameters) || Array.isArray(row.features) || isNode(row.capabilities) && Object.keys(row.capabilities).some(name => TOOLS.test(name))) ? false : undefined;
    const most = number(...inner.map(one => one.max_output_tokens ?? one.max_completion_tokens), row.max_output_tokens, row.outputTokenLimit, row.max_completion_tokens, row.max_tokens);
    const created = number(row.created) ?? (Date.parse(textOf(row.created_at) || textOf(row.published_time)) / 1000 || undefined);
    const name = [row.display_name, row.displayName, row.name].map(textOf).find(one => one && one !== id && !one.startsWith('models/'));
    return [{ id, ...name && { name }, ...context && { context }, ...most && { most }, ...tools !== undefined && { tools }, ...created && { created } }];
  });
  return [...new Map(found.map(one => [one.id, one])).values()];
}

export function listAddress({ provider: id, baseUrl, api }: Connection): string {
  const own = provider(id)?.list;
  if (own?.startsWith('/')) return new URL(baseUrl).origin + own;
  return `${baseUrl}/${own && api !== 'anthropic' ? own : api === 'anthropic' ? 'v1/models?limit=1000' : 'models'}`;
}

/** The list, or nothing where there is none. A refused key is thrown: it says more than a list. */
export async function listModels(connection: Connection, fetch: Fetch, signal: AbortSignal, ms = 20_000): Promise<ModelInfo[]> {
  const { key, api, provider: id } = connection;
  const headers = { accept: 'application/json', ...connection.headers, ...api === 'anthropic' && { 'anthropic-version': '2023-06-01', ...key && { 'x-api-key': key } }, ...key && !(api === 'anthropic' && id === 'anthropic') && { authorization: `Bearer ${key}` }, ...key && id === 'gemini' && { 'x-goog-api-key': key } };
  const read = async (address: string) => {
    const response = await fetch(address, { method: 'GET', headers, signal });
    return { response, text: await response.text() };
  };
  const { response, text } = await within(read(listAddress(connection)), ms, signal, () => new Error('it did not answer in time')).catch((error: unknown) => { signal.throwIfAborted(); throw notReached(connection, error); });
  if (!response.ok) {
    const problem = problemOf(connection, response.status, text, response.headers);
    if (problem.reason === 'KEY_REFUSED' && response.status !== 403 || problem.reason === 'NO_CREDIT' || problem.reason === 'NOT_SERVED_HERE') throw problem;
    return [];
  }
  try { return modelsFrom(JSON.parse(text)); } catch { return []; }
}

/** Made for one kind of work, or half finished: not what somebody wants who named none. */
const SPECIAL = /preview|exp(?:erimental)?\b|beta|vision|[-_]vl|coder?\b|math|character|roleplay|search|research|thinking|distill|instruct|base\b|\bmt\b|[-_](?:nano|tiny|0\.\d+b|1b|2b)|free$/i;
/** Those worth a try when no model was named, the best first: known to call tools, for everything, new. */
export function usualModels(models: readonly ModelInfo[]): ModelInfo[] {
  const dated = (one: ModelInfo) => /[-@](?:20\d\d-?\d\d-?\d\d|\d{4})$/.test(one.id) && models.some(other => one.id.startsWith(`${other.id}-`));
  const worth = (one: ModelInfo) => (one.tools === true ? 4 : one.tools === false ? -8 : 0) + (SPECIAL.test(one.id) ? 0 : 2) + (dated(one) ? 0 : 1);
  return models.map((one, i) => ({ one, i })).sort((a, b) => worth(b.one) - worth(a.one) || (b.one.created ?? 0) - (a.one.created ?? 0) || a.i - b.i).map(({ one }) => one);
}

/** `tools`: missing when it answered in words. Only a refusal of the provider says that it cannot. */
export type Tested = { ok: true; ms: number; model: string; tools?: boolean; models: ModelInfo[]; api: ModelApi; baseUrl: string }
  | { ok: false; reason: Reason; message: string; helps: Help[]; models: ModelInfo[] };

const PING = { name: 'waymark_ping', description: 'Answers "pong". It is called once to see whether tools can be called.', inputSchema: { type: 'object', properties: { word: { type: 'string', description: 'Always "ping".' } }, required: ['word'] } };
/** One try each for so many models of a list: enough to pass one that is listed and not allowed for this key. */
const CANDIDATES = 4;
const NO_NAME = 'default';

async function question(connection: Connection, model: string, fetch: Fetch, signal: AbortSignal, patience: Patience, withTool: boolean): Promise<{ ms: number; called: boolean }> {
  const began = performance.now();
  const ask: Ask = { connection, model, signal, tools: withTool ? [PING] : [], longest: 2048, system: 'You check a connection. Answer in as few words as possible.', messages: [{ role: 'person', text: withTool ? 'Call the tool waymark_ping once, with the word "ping".' : 'Say "ok".' }] };
  let called = false;
  for await (const event of askModel(ask, fetch, patience)) if (event.type === 'end') called = event.answer.calls.some(call => call.name === PING.name);
  return { ms: Math.round(performance.now() - began), called };
}

/** A model that can call tools answers such a small question in words now and then, so it is asked twice. */
async function tryModel(connection: Connection, model: string, fetch: Fetch, signal: AbortSignal, patience: Patience): Promise<{ ms: number; tools?: boolean }> {
  try {
    const { ms, called } = await question(connection, model, fetch, signal, patience, true);
    return called || (await question(connection, model, fetch, signal, patience, true)).called ? { ms, tools: true } : { ms };
  } catch (error) {
    if (!(error instanceof ModelError) || error.reason !== 'NO_TOOLS') throw error;
    return { ms: (await question(connection, model, fetch, signal, patience, false)).ms, tools: false };
  }
}

/**
 * Asks the provider one short question with one harmless tool. Without a model it takes the best of the list, and
 * where the address was only guessed (`sure: false`) it tries the other ways on the same host.
 */
export async function testConnection(first: Connection & { sure?: boolean }, model: string | null, fetch: Fetch, signal: AbortSignal, silenceMs = 60_000): Promise<Tested> {
  const patience: Patience = { silenceMs, pausesMs: [1500], longestMs: 10_000 };
  const ways = [{ api: first.api, baseUrl: first.baseUrl }, ...first.sure === false ? otherWays(first.api, first.baseUrl) : []];
  let worst: ModelError | undefined, models: ModelInfo[] = [];
  for (const way of ways) {
    const connection = { ...first, ...way };
    try {
      const listed = await listModels(connection, fetch, signal);
      if (listed.length) models = listed;
      const candidates = model ? [model] : usualModels(models).slice(0, CANDIDATES).map(({ id }) => id);
      // Without a list a question with no real name still tells whether models are there at all; programs with one model take any name.
      for (const candidate of candidates.length ? candidates : [NO_NAME]) {
        try {
          const { ms, tools } = await tryModel(connection, candidate, fetch, signal, patience);
          return { ok: true, ms, model: candidate, ...tools !== undefined && { tools }, models, ...way };
        } catch (error) {
          if (!(error instanceof ModelError) || !(error.reason === 'MODEL_GONE' || candidate === NO_NAME && error.reason === 'NOT_TAKEN')) throw error;
          worst = candidate === NO_NAME ? new ModelError('MODEL_GONE', `${connection.name}: it gives no list of its models, so one has to be named`, { provider: connection.provider }) : error;
        }
      }
      return failed(worst!, models);
    } catch (error) {
      signal.throwIfAborted();
      const problem = error instanceof ModelError ? error : notReached(connection, error);
      // Only "not here" is a reason to look elsewhere on the host; every other answer came from the right place.
      worst = worst && problem.reason === 'WRONG_ADDRESS' ? worst : problem;
      if (!['WRONG_ADDRESS', 'ANSWER_BROKEN'].includes(problem.reason)) break;
    }
  }
  return failed(worst!, models);
}
const failed = (problem: ModelError, models: ModelInfo[]): Tested => ({ ok: false, reason: problem.reason, message: problem.message, helps: helpsFor(problem.reason, problem.provider), models });
