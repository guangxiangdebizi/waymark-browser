import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A provider of models that runs here and says what a test tells it to. It speaks the three protocols, keeps to their
 * rules as strictly as the real ones do (a call without its result, thoughts that were changed, a key that is wrong) and
 * can misbehave: raw pieces, a line that is cut, one that says nothing.
 */

export interface Reply {
  text?: string;
  thought?: string;
  calls?: { name: string; input?: unknown }[];
  /** What it says it used; false says nothing. */
  usage?: { input: number; output: number } | false;
  /** Instead of all that: a refusal, or what is written as it is. */
  error?: { status: number; body: unknown; headers?: Record<string, string> };
  raw?: readonly (string | Uint8Array)[];
  type?: string;
  /** Between two pieces. */
  everyMs?: number;
  /** After its pieces: the line stays open and says nothing, or is cut. */
  then?: 'silence' | 'cut';
}
/** What was asked, the same for every protocol. `results`: what came of the calls since the last answer. */
export interface Asked {
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
  system: string;
  said: string;
  results: string[];
  tools: string[];
  /** Whether whoever asked was still there at the end. */
  gone?: true;
}
export type Brain = (asked: Asked, turn: number) => Reply | Promise<Reply>;

type Node = Record<string, unknown>;
const list = (value: unknown): Node[] => Array.isArray(value) ? value as Node[] : [];
const textIn = (content: unknown): string => typeof content === 'string' ? content : list(content).filter(({ type }) => type === 'text' || type === 'input_text').map(({ text }) => String(text)).join('\n');
const contentIn = (content: unknown): string => typeof content === 'string' ? content : textIn(content);
const plain = (value: unknown): string => JSON.stringify(value, (name, one: unknown) => name === 'cache_control' ? undefined : one);
const seal = (...before: unknown[]): string => createHash('sha256').update(before.map(plain).join('\n')).digest('base64url').slice(0, 24);

/** Ollama, vLLM and MiniMax read the arguments of earlier calls again. */
const readable = (given: unknown): boolean => { try { return typeof JSON.parse(String(given)) === 'object'; } catch { return false; } };

/** What the real ones answer with 400, because nobody notices it otherwise. */
function wrongIn(path: string, body: Node): string | undefined {
  if (path.endsWith('/chat/completions')) {
    const messages = list(body.messages);
    for (const [i, { role, tool_calls: calls }] of messages.entries()) if (role === 'assistant' && calls) {
      const answered = new Set<unknown>();
      for (let next = i + 1; messages[next]?.role === 'tool'; next++) answered.add(messages[next].tool_call_id);
      const missing = list(calls).find(({ id }) => !answered.has(id));
      if (list(calls).some(call => !readable((call.function as Node).arguments))) return 'invalid tool call arguments';
      if (missing) return `An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'. The following tool_call_ids did not have response messages: ${String(missing.id)}`;
      if (body.model === 'thinker' && !messages[i].reasoning_content) return 'The `reasoning_content` in the thinking mode must be passed back to the API.';
    }
    return messages.some(({ role }, i) => role === 'tool' && !['tool', 'assistant'].includes(String(messages[i - 1]?.role))) ? "messages with role 'tool' must be a response to a preceeding message with 'tool_calls'" : undefined;
  }
  if (path.endsWith('/responses')) return list(body.input).some(({ type, arguments: given }) => type === 'function_call' && !readable(given)) ? 'invalid function arguments json string' : undefined;
  if (!path.endsWith('/messages')) return undefined;
  const messages = list(body.messages);
  for (const [i, { role, content }] of messages.entries()) {
    if (i && role === messages[i - 1].role) return `messages: roles must alternate between "user" and "assistant", but found multiple "${String(role)}" roles in a row`;
    for (const block of list(content)) {
      if (block.type === 'text' && !String(block.text).trim()) return `messages.${i}: text content blocks must be non-empty`;
      if (block.type === 'tool_use' && !list(messages[i + 1]?.content).some(one => one.type === 'tool_result' && one.tool_use_id === block.id)) return `messages.${i}: \`tool_use\` ids were found without \`tool_result\` blocks immediately after: ${String(block.id)}`;
      if (block.type === 'thinking' && block.signature !== seal(body.system, body.tools, messages.slice(0, i))) return `messages.${i}.content.0: this thinking block is bound to a different conversation`;
    }
  }
  return undefined;
}

function askedIn(path: string, headers: IncomingMessage['headers'], body: Node): Asked {
  const rows = path.endsWith('/responses') ? list(body.input) : list(body.messages);
  const lastAnswer = rows.findLastIndex(({ role, type }) => role === 'assistant' || type === 'function_call');
  const since = rows.slice(lastAnswer + 1);
  const results = since.flatMap(row => row.role === 'tool' ? [contentIn(row.content)] : row.type === 'function_call_output' ? [String(row.output)] : list(row.content).filter(({ type }) => type === 'tool_result').map(one => contentIn(one.content)));
  const system = path.endsWith('/responses') ? String(body.instructions) : path.endsWith('/messages') ? textIn(body.system) : contentIn(rows.find(({ role }) => role === 'system')?.content);
  const people = rows.filter(({ role }) => role === 'user').map(({ content }) => textIn(content)).filter(Boolean);
  return { path, headers, body, system, said: people.at(-1) ?? '', results, tools: list(body.tools).map(tool => String((tool.function as Node | undefined)?.name ?? tool.name)) };
}

const pieces = (text: string): string[] => text.match(/[\s\S]{1,12}/g) ?? [];
let ids = 0;

function chat(reply: Reply): string[] {
  const chunk = (delta: Node, finish: string | null = null) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'stand-in', choices: [{ index: 0, delta, finish_reason: finish }], usage: null })}\n\n`;
  const { calls = [], usage } = reply;
  return [
    chunk({ role: 'assistant', content: '' }), ...pieces(reply.thought ?? '').map(text => chunk({ reasoning_content: text })), ...pieces(reply.text ?? '').map(text => chunk({ content: text })),
    ...calls.flatMap(({ name, input }, index) => [chunk({ tool_calls: [{ index, id: `call_${++ids}`, type: 'function', function: { name, arguments: '' } }] }), ...pieces(JSON.stringify(input ?? {})).map(text => chunk({ tool_calls: [{ index, function: { arguments: text } }] }))]),
    chunk({}, calls.length ? 'tool_calls' : 'stop'),
    ...usage === false ? [] : [`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: usage?.input ?? 100, completion_tokens: usage?.output ?? 10, total_tokens: 110 } })}\n\n`], 'data: [DONE]\n\n'
  ];
}

function messages(reply: Reply, body: Node): string[] {
  const event = (type: string, more: Node) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  const { calls = [], usage } = reply, out: string[] = [];
  let index = -1;
  const block = (start: Node, deltas: Node[]) => { index++; out.push(event('content_block_start', { index, content_block: start }), ...deltas.map(delta => event('content_block_delta', { index, delta })), event('content_block_stop', { index })); };
  out.push(event('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', content: [], model: 'stand-in', stop_reason: null, usage: { input_tokens: usage ? usage.input : 100, output_tokens: 1 } } }), event('ping', {}));
  if (reply.thought !== undefined) block({ type: 'thinking', thinking: '', signature: '' }, [...pieces(reply.thought).map(text => ({ type: 'thinking_delta', thinking: text })), { type: 'signature_delta', signature: seal(body.system, body.tools, body.messages) }]);
  if (reply.text) block({ type: 'text', text: '' }, pieces(reply.text).map(text => ({ type: 'text_delta', text })));
  for (const { name, input } of calls) block({ type: 'tool_use', id: `toolu_${++ids}`, name, input: {} }, ['', ...pieces(JSON.stringify(input ?? {}))].map(text => ({ type: 'input_json_delta', partial_json: text })));
  out.push(event('message_delta', { delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: usage ? usage.output : 10 } }), event('message_stop', {}));
  return out;
}

function responses(reply: Reply): string[] {
  const event = (type: string, more: Node) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  const { calls = [], usage } = reply;
  const items: Node[] = [...reply.thought !== undefined ? [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed' }] : [], ...reply.text ? [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: reply.text, annotations: [] }] }] : [],
    ...calls.map(({ name, input }) => ({ type: 'function_call', id: `fc_${++ids}`, call_id: `call_${ids}`, name, arguments: JSON.stringify(input ?? {}), status: 'completed' }))];
  return [event('response.created', { response: { id: 'r1', status: 'in_progress' } }), ...pieces(reply.text ?? '').map(delta => event('response.output_text.delta', { output_index: 0, content_index: 0, delta })),
    ...items.map((item, output_index) => event('response.output_item.done', { output_index, item })), event('response.completed', { response: { id: 'r1', status: 'completed', output: items, usage: { input_tokens: usage ? usage.input : 100, output_tokens: usage ? usage.output : 10 } } })];
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export interface ModelServer {
  url: string;
  asked: Asked[];
  /** Answers to come, before the brain is asked. */
  next(...replies: Reply[]): void;
  think(brain: Brain): void;
  /** What `/models` answers, as it is; undefined is 404. */
  list: unknown;
  /** The only key that is let in, if there is one. */
  key?: string;
  close(): Promise<void>;
}

export async function startModelServer(first: Brain = () => ({ text: 'ok' })): Promise<ModelServer> {
  const waiting: Reply[] = [];
  let brain = first, turn = 0;
  const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => { response.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json', ...headers }); response.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const path = request.url!.split('?')[0], given = String(request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /, '') ?? '');
    if (server.key && given !== server.key) return json(response, 401, { error: { message: `Incorrect API key provided: ${given}`, type: 'invalid_request_error', code: 'invalid_api_key' } });
    if (request.method === 'GET') return server.list === undefined || !/^\/(?:v1\/models|api\/tags)$/.test(path) ? json(response, 404, '<!doctype html><title>404</title>') : json(response, 200, server.list);
    if (!/^\/v1\/(?:chat\/completions|messages|responses)$/.test(path)) return json(response, 404, '<!doctype html><title>Not found</title>');
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Node, asked = askedIn(path, request.headers, body);
    server.asked.push(asked);
    const wrong = wrongIn(path, body);
    if (wrong) return json(response, 400, path.endsWith('/messages') ? { type: 'error', error: { type: 'invalid_request_error', message: wrong } } : { error: { message: wrong, type: 'invalid_request_error' } });
    const reply = waiting.shift() ?? await brain(asked, turn++);
    if (reply.error) return json(response, reply.error.status, reply.error.body, reply.error.headers);
    response.once('close', () => { if (!response.writableFinished) asked.gone = true; });
    response.writeHead(200, { 'content-type': reply.type ?? 'text/event-stream' });
    for (const piece of reply.raw ?? (path.endsWith('/messages') ? messages(reply, body) : path.endsWith('/responses') ? responses(reply) : chat(reply))) {
      if (response.destroyed) return;
      response.write(piece);
      if (reply.everyMs) await wait(reply.everyMs);
    }
    if (reply.then === 'cut') { await wait(20); response.destroy(); } else if (reply.then !== 'silence') response.end();
  };
  const http = createServer((request, response) => { void answer(request, response).catch(error => { console.error('model server:', error); response.destroy(); }); });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const server: ModelServer = {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, asked: [], list: { object: 'list', data: [{ id: 'stand-in', object: 'model', created: 1 }] },
    next: (...replies) => { waiting.push(...replies); }, think: next => { brain = next; turn = 0; },
    close: () => new Promise(resolve => { http.closeAllConnections(); http.close(() => resolve()); })
  };
  return server;
}
