import type { Ask, Connection, Fetch, ModelApi, ModelEvent } from '../types.js';
import { anthropic } from './anthropic.js';
import { openaiChat } from './openaiChat.js';
import { openaiResponses } from './openaiResponses.js';
import { ModelError, notReached, problemOf, saidIn } from './problems.js';
import type { Node, Protocol } from './protocol.js';
import { piecesOf, sentBy, within } from './stream.js';

const PROTOCOLS: Readonly<Record<ModelApi, Protocol>> = { 'openai-chat': openaiChat, 'openai-responses': openaiResponses, anthropic };

export interface Patience {
  /** So long may a line be without a sign of life. */
  silenceMs: number;
  /** Pauses between tries when the provider names none; as many tries follow. */
  pausesMs: readonly number[];
  /** A provider that wants to wait longer is told to the person instead. */
  longestMs: number;
}
/**
 * Models think for minutes without a word, so five minutes are given. A limit for each minute is over within one, and
 * an overloaded provider mostly after a few seconds; four tries reach over both.
 */
export const PATIENCE: Patience = { silenceMs: 300_000, pausesMs: [2000, 8000, 20_000, 45_000], longestMs: 120_000 };

/**
 * Fields somebody refuses: the words of the refusal, and what the request is without them. It is learnt once for each
 * model and address, so only the first question of a day is asked twice.
 */
const REMEDIES: readonly { name: string; said: RegExp; change: (body: Node, said: string) => void }[] = [
  { name: 'usage', said: /stream_options|include_usage/i, change: body => { delete body.stream_options; } },
  { name: 'effort', said: /reasoning_effort/i, change: body => { body.reasoning_effort = 'none'; } },
  { name: 'kept', said: /cache_control/i, change: body => { const drop = (value: unknown): void => { if (Array.isArray(value)) value.forEach(drop); else if (typeof value === 'object' && value !== null) { delete (value as Node).cache_control; Object.values(value).forEach(drop); } }; drop([body.system, body.messages]); } },
  { name: 'sealed', said: /encrypted_content|['"]?include['"]? (?:is|param)/i, change: body => { delete body.include; } },
  { name: 'store', said: /['"`]?store['"`]?.{0,30}(?:unsupported|not supported|unknown|unrecognized|must be)/i, change: body => { delete body.store; } },
  { name: 'strict', said: /\bstrict\b/i, change: body => { for (const tool of (body.tools ?? []) as Node[]) { delete tool.strict; if (tool.function) delete (tool.function as Node).strict; } } },
  { name: 'renamed', said: /max_tokens.{0,80}max_completion_tokens/i, change: body => { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; } },
  { name: 'shorter', said: /max_(?:completion_|output_)?tokens/i, change: (body, said) => {
    const named = [...said.matchAll(/\d[\d,_]{2,}/g)].map(([number]) => Number(number.replace(/[,_]/g, ''))).filter(number => number >= 256);
    for (const name of ['max_tokens', 'max_completion_tokens']) if (name in body) body[name] = named.length ? Math.min(...named) : 4096;
  } }
];
const learnt = new Map<string, { name: string; said: string }[]>();

/** Names a relay cannot override: the key belongs in its own place, and a cookie never belongs here. */
function headersOf({ headers }: Connection, own: Record<string, string>): Record<string, string> {
  return { accept: 'text/event-stream, application/json', 'content-type': 'application/json', ...headers, ...own };
}

async function* once(ask: Ask, fetch: Fetch, silenceMs: number): AsyncGenerator<ModelEvent> {
  const protocol = PROTOCOLS[ask.connection.api];
  // What is given up is ended there as well, or the provider goes on with an answer nobody hears.
  const own = new AbortController(), signal = AbortSignal.any([ask.signal, own.signal]);
  try { yield* read(ask, protocol, fetch, silenceMs, signal); } finally { own.abort(); }
}
async function* read(ask: Ask, protocol: Protocol, fetch: Fetch, silenceMs: number, signal: AbortSignal): AsyncGenerator<ModelEvent> {
  const { connection } = ask, body = protocol.body(ask);
  for (const { name, said } of learnt.get(placeOf(ask)) ?? []) REMEDIES.find(remedy => remedy.name === name)!.change(body, said);
  const response = await within(fetch(connection.baseUrl + protocol.path, { method: 'POST', headers: headersOf(connection, protocol.headers(connection)), body: JSON.stringify(body), signal }), silenceMs, signal,
    () => new ModelError('PROVIDER_DOWN', `${connection.name}: no answer for ${Math.round(silenceMs / 1000)} seconds`, { provider: connection.provider, again: true })).catch((error: unknown) => { if (signal.aborted) throw error; throw notReached(connection, error); });
  if (!response.ok) throw problemOf(connection, response.status, await within(response.text(), 30_000, signal, () => new Error('no body')).catch(() => ''), response.headers);
  // Gateways refuse with status 200 and an object of their own, `{"success": false, "message": …}`: no piece of any protocol.
  let beside: Node | undefined;
  const no = (piece: Node) => problemOf(connection, undefined, piece, undefined, 'NOT_TAKEN');
  async function* heard() {
    for await (const one of piecesOf(sentBy(response, connection, silenceMs, signal), connection)) {
      if (one.piece.success === false) throw no(one.piece);
      if (!one.piece.choices && saidIn(one.piece).text) beside = one.piece;
      yield one;
    }
  }
  const refused = (piece: unknown) => piece !== undefined ? problemOf(connection, undefined, piece)
    : beside ? no(beside) : new ModelError('ANSWER_BROKEN', `${connection.name}: the answer ended in the middle`, { provider: connection.provider, again: true });
  try {
    for await (const event of protocol.read(heard(), ask, refused)) {
      if (beside && event.type === 'end' && !event.answer.text && !event.answer.calls.length) throw no(beside);
      yield event;
    }
  } catch (error) {
    if (signal.aborted || error instanceof ModelError) throw error;
    throw new ModelError('ANSWER_BROKEN', `${connection.name}: the line broke in the middle of the answer`, { provider: connection.provider, again: true });
  }
}
const placeOf = ({ connection, model }: Ask) => `${connection.api} ${connection.baseUrl} ${model}`;

function remedyFor(ask: Ask, problem: ModelError): boolean {
  if (problem.status === undefined || problem.status >= 500 || problem.status === 401) return false;
  const place = placeOf(ask), done = learnt.get(place) ?? [];
  const remedy = REMEDIES.find(({ name, said }) => said.test(problem.message) && !done.some(one => one.name === name));
  if (!remedy) return false;
  learnt.set(place, [...done, { name: remedy.name, said: problem.message.replace(/ \(\d{3}\)$/, '') }]);
  return true;
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason as Error);
  const stop = () => { clearTimeout(timer); reject(signal.reason as Error); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

/**
 * One question to a model, with its answer as it comes. What passes by itself is waited for: a limit for each minute, an
 * overloaded provider, a line that broke. Everything else is thrown as a ModelError.
 */
export async function* askModel(ask: Ask, fetch: Fetch, patience: Patience = PATIENCE): AsyncGenerator<ModelEvent> {
  for (let tries = 0; ; ) {
    let begun = false;
    try {
      for await (const event of once(ask, fetch, patience.silenceMs)) { begun ||= event.type === 'text' || event.type === 'thought'; yield event; }
      return;
    } catch (error) {
      ask.signal.throwIfAborted();
      const problem = error instanceof ModelError ? error : notReached(ask.connection, error);
      if (!begun && remedyFor(ask, problem)) continue;
      // "Again after 0 seconds" is no pause: all tries would be over in one moment.
      const waitMs = problem.waitMs || patience.pausesMs[tries];
      if (!problem.again || tries >= patience.pausesMs.length || waitMs > patience.longestMs) throw problem;
      tries++;
      if (begun) yield { type: 'restart' };
      yield { type: 'pause', until: Date.now() + waitMs, reason: problem.reason };
      await pause(waitMs, ask.signal);
    }
  }
}
