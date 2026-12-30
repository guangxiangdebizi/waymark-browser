import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { askModel, type Patience } from '../src/assistant/clients/ask.js';
import { ModelError } from '../src/assistant/clients/problems.js';
import type { Answer, Ask, Connection, Message, ModelApi, ModelEvent, ToolSpec } from '../src/assistant/types.js';
import { startModelServer, type ModelServer, type Reply } from './fixtures/modelServer.js';

/** The clients against a provider that runs here: what the vendors document, and what compatible servers really send. */

let server: ModelServer;
before(async () => { server = await startModelServer(); });
after(() => server.close());

const APIS: readonly ModelApi[] = ['openai-chat', 'openai-responses', 'anthropic'];
const connection = (api: ModelApi = 'openai-chat', more: Partial<Connection> = {}): Connection => ({ api, baseUrl: api === 'anthropic' ? server.url : `${server.url}/v1`, key: 'sk-invented-0123456789abcdef', headers: {}, provider: 'other', name: 'Stand-in', ...more });
const QUICK: Patience = { silenceMs: 5000, pausesMs: [10, 10], longestMs: 1000 };
const LOOK: ToolSpec = { name: 'look', description: 'Looks at a page.', inputSchema: { $schema: 'x', type: 'object', properties: { page: { type: 'integer' }, how: { const: 'all' } }, additionalProperties: false } };
const asking = (more: Partial<Ask> = {}): Ask => ({ connection: connection(), model: 'stand-in', system: 'Be short.', tools: [LOOK], messages: [{ role: 'person', text: 'Hello' }], signal: new AbortController().signal, ...more });

async function hear(ask: Ask, patience = QUICK) {
  const events: ModelEvent[] = [];
  for await (const event of askModel(ask, fetch, patience)) events.push(event);
  const end = events.at(-1)!;
  assert.equal(end.type, 'end');
  const said = (type: 'text' | 'thought') => events.filter(event => event.type === type).map(event => (event as { text: string }).text).join('');
  return { events, end: end as Extract<ModelEvent, { type: 'end' }>, text: said('text'), thought: said('thought') };
}
const refusal = async (ask: Ask, patience = QUICK): Promise<ModelError> => {
  try { await hear(ask, patience); } catch (error) { assert.ok(error instanceof ModelError, String(error)); return error; }
  throw new Error('it was not refused');
};
const data = (...pieces: unknown[]) => pieces.map(piece => `data: ${typeof piece === 'string' ? piece : JSON.stringify(piece)}\n\n`);
const delta = (value: unknown, finish: string | null = null) => ({ choices: [{ index: 0, delta: value, finish_reason: finish }] });

for (const api of APIS) {
  test(`${api}: words, thoughts, two calls and what it cost come as they are said`, async () => {
    server.next({ text: 'I look at both pages. 我先看看。', thought: 'Two pages, one after the other.', calls: [{ name: 'look', input: { page: 1 } }, { name: 'look', input: { page: 2, how: 'all "quoted" \\ 引号' } }], usage: { input: 1200, output: 34 } });
    const { events, end, text, thought } = await hear(asking({ connection: connection(api) }));
    assert.equal(text, 'I look at both pages. 我先看看。');
    assert.equal(end.answer.text, text);
    if (api !== 'openai-responses') assert.equal(thought, 'Two pages, one after the other.');
    assert.ok(events.filter(event => event.type === 'text').length > 1, 'in pieces');
    assert.deepEqual(end.answer.calls.map(({ name, input }) => [name, input]), [['look', { page: 1 }], ['look', { page: 2, how: 'all "quoted" \\ 引号' }]]);
    assert.equal(end.stop, 'calls');
    assert.equal(end.usage!.input, 1200);
    assert.equal(end.usage!.output, 34);
  });

  test(`${api}: an answer goes back word for word, with the result of each call`, async () => {
    const messages: Message[] = [{ role: 'person', text: 'What is on page 1?' }];
    server.next({ thought: 'I have to look.', calls: [{ name: 'look', input: { page: 1 } }] }, { text: 'A mouse.' }, { text: 'Bye.' });
    const model = api === 'openai-chat' ? 'thinker' : 'stand-in';
    const first = (await hear(asking({ connection: connection(api), model, messages }))).end.answer;
    messages.push(first, { role: 'results', results: [{ id: first.calls[0].id, name: 'look', text: 'page 1: a mouse, 12 €' }] });
    const second = (await hear(asking({ connection: connection(api), model, messages }))).end.answer;
    assert.deepEqual(server.asked.at(-1)!.results, ['page 1: a mouse, 12 €']);
    messages.push(second, { role: 'person', text: 'Thank you' });
    assert.equal((await hear(asking({ connection: connection(api), model, messages }))).text, 'Bye.');
    assert.equal(server.asked.at(-1)!.said, 'Thank you');
  });

  test(`${api}: a conversation begun with another provider goes on, and a call that was never finished has a result`, async () => {
    const other: Answer = { role: 'assistant', text: 'I look.', calls: [{ id: 'x1', name: 'look', input: { page: 1 } }, { id: 'x2', name: 'look', input: { page: 2 } }], raw: { api: api === 'anthropic' ? 'openai-chat' : 'anthropic', model: 'another', provider: 'openai', body: { odd: true } } };
    server.next({ text: 'Fine.' });
    await hear(asking({ connection: connection(api), messages: [{ role: 'person', text: 'Go' }, other, { role: 'results', results: [{ id: 'x1', name: 'look', text: 'seen' }] }, { role: 'person', text: 'And?' }] }));
    assert.ok(!JSON.stringify(server.asked.at(-1)!.body).includes('odd'), 'what only the other provider knows stays out');
    assert.match(JSON.stringify(server.asked.at(-1)!.body), /This was not run\./);
    assert.equal(server.asked.at(-1)!.said.endsWith('And?'), true);
  });

  test(`${api}: a stop ends the request at once`, async () => {
    const stop = new AbortController(), before = server.asked.length;
    server.next({ text: 'word '.repeat(200), everyMs: 20 });
    const began = performance.now();
    await assert.rejects(async () => { for await (const event of askModel(asking({ connection: connection(api), signal: stop.signal }), fetch, QUICK)) if (event.type === 'text') stop.abort(new Error('stopped by the person')); }, /stopped by the person/);
    assert.ok(performance.now() - began < 3000);
    for (let i = 0; i < 100 && !server.asked[before].gone; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(server.asked[before].gone, 'the provider sees that nobody listens any more');
  });

  test(`${api}: a line that says nothing is given up, and one that breaks in the middle is asked again`, async () => {
    server.next({ raw: [], then: 'silence' }, { raw: [], then: 'silence' }, { raw: [], then: 'silence' });
    const silent = await refusal(asking({ connection: connection(api) }), { ...QUICK, silenceMs: 150 });
    assert.equal(silent.reason, 'PROVIDER_DOWN');
    assert.match(silent.message, /nothing came for|no answer for/);
    const begun = api === 'anthropic' ? ['event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n', 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n', 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half a "}}\n\n']
      : api === 'openai-chat' ? data(delta({ content: 'half a ' })) : ['event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"half a "}\n\n'];
    for (const then of ['cut', undefined] as const) {
      server.next({ raw: begun, then }, { text: 'whole' });
      const { events } = await hear(asking({ connection: connection(api) }));
      assert.deepEqual(events.map(event => event.type).filter(type => type !== 'text' && type !== 'end'), ['restart', 'pause']);
      assert.equal((events.at(-1) as { answer: Answer }).answer.text, 'whole');
    }
  });

  test(`${api}: the limit for each minute is waited for as long as the provider says`, async () => {
    server.next({ error: { status: 429, body: { error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } }, headers: { 'retry-after-ms': '120' } } }, { text: 'now' });
    const began = Date.now();
    const { events, text } = await hear(asking({ connection: connection(api) }));
    assert.equal(text, 'now');
    const pause = events[0] as Extract<ModelEvent, { type: 'pause' }>;
    assert.equal(pause.reason, 'TOO_FAST');
    assert.ok(Date.now() - began >= 110 && pause.until - began >= 100);
    server.next({ error: { status: 429, body: { error: { message: 'Rate limit reached' } }, headers: { 'retry-after': '3600' } } });
    assert.equal((await refusal(asking({ connection: connection(api) }))).waitMs, 3_600_000, 'an hour is for the person to decide');
    server.next(...[1, 2].map(() => ({ error: { status: 429, body: { error: { message: 'Rate limit reached' } }, headers: { 'retry-after': '0' } } })), { text: 'and now' });
    const again = Date.now();
    assert.equal((await hear(asking({ connection: connection(api) }), { ...QUICK, pausesMs: [80, 80] })).text, 'and now');
    assert.ok(Date.now() - again >= 150, 'no time named by the provider is no reason to use up all tries at once');
  });
}

/** Pieces as compatible servers send them, and what must be read out of them. */
const ODD: { name: string; raw: Reply['raw']; type?: string; text?: string; thought?: string; calls?: [string, unknown][]; stop?: string; usage?: number }[] = [
  { name: 'DeepSeek: lines that keep the connection alive, usage with the last words', raw: [': keep-alive\n\n', ...data(delta({ role: 'assistant', content: null, reasoning_content: 'Hm' }), delta({ content: null, reasoning_content: '.' }), delta({ content: 'Yes', reasoning_content: null })), ': keep-alive\n\n', ...data({ ...delta({ content: '' }, 'stop'), usage: { prompt_tokens: 7, completion_tokens: 3, prompt_cache_hit_tokens: 5 } }, '[DONE]')], text: 'Yes', thought: 'Hm.', usage: 7 },
  { name: 'Gemini: two calls without a number, each whole, with a signature', raw: data(delta({ role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'look', arguments: '{"page":1}' }, extra_content: { google: { thought_signature: 'SIG' } } }] }), delta({ tool_calls: [{ id: 'b', type: 'function', function: { name: 'look', arguments: '{"page":2}' } }] }, 'stop'), '[DONE]'), calls: [['look', { page: 1 }], ['look', { page: 2 }]], stop: 'calls' },
  { name: 'no ids at all, and the arguments as an object', raw: data(delta({ tool_calls: [{ function: { name: 'look', arguments: { page: 1 } } }] }), delta({ tool_calls: [{ function: { name: 'look', arguments: { page: 2 } } }] }), delta({}, 'tool_calls')), calls: [['look', { page: 1 }], ['look', { page: 2 }]], stop: 'calls' },
  { name: 'the name again in every piece', raw: data(...['{"pa', 'ge":', '3}'].map(text => delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'look', arguments: text } }] })), delta({}, 'tool_calls'), '[DONE]'), calls: [['look', { page: 3 }]], stop: 'calls' },
  { name: 'two calls whose pieces are mixed', raw: data(delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'look', arguments: '{"page"' } }, { index: 1, id: 'b', function: { name: 'look', arguments: '{"page":' } }] }), delta({ tool_calls: [{ index: 1, function: { arguments: '2}' } }, { index: 0, function: { arguments: ':1}' } }] }), delta({}, 'tool_calls'), '[DONE]'), calls: [['look', { page: 1 }], ['look', { page: 2 }]], stop: 'calls' },
  { name: 'Mistral: the content is a list once it thinks', raw: data(delta({ role: 'assistant', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Hm' }] }] }), delta({ content: [{ type: 'text', text: 'Ja' }] }), delta({ content: '.' }, 'stop'), '[DONE]'), text: 'Ja.', thought: 'Hm' },
  { name: 'thoughts between two marks, cut anywhere', raw: data(...['<th', 'ink>so', ' so</', 'think>\n\n', 'Good'].map(content => delta({ content })), delta({}, 'stop'), '[DONE]'), text: 'Good', thought: 'so so' },
  { name: 'OpenRouter: thoughts by their own name, a price, the end said twice', raw: [': OPENROUTER PROCESSING\n\n', ...data(delta({ reasoning: 'a', reasoning_details: [{ type: 'reasoning.text', text: 'a', index: 0 }] }), delta({ reasoning: 'b', reasoning_details: [{ type: 'reasoning.text', text: 'b', index: 0, signature: 'S' }] }), delta({ content: 'c' }, 'stop'), { ...delta({ content: '' }, 'stop'), usage: { prompt_tokens: 9, completion_tokens: 1, cost: 0.002 } }, '[DONE]')], text: 'c', thought: 'ab', usage: 9 },
  { name: 'usage in every piece, no [DONE], other line endings', raw: data({ ...delta({ content: 'x' }), usage: { prompt_tokens: 1, completion_tokens: 1 } }, { ...delta({ content: 'y' }, 'eos'), usage: { prompt_tokens: 4, completion_tokens: 2 } }).map(piece => piece.replace(/\n/g, '\r\n')), text: 'xy', usage: 4 },
  { name: 'not streamed although it was asked for', type: 'application/json', raw: [JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'All at once', tool_calls: [{ id: 'a', type: 'function', function: { name: 'look', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 2, completion_tokens: 2 } }, null, 2)], text: 'All at once', calls: [['look', {}]], stop: 'calls', usage: 2 },
  { name: 'ends in one piece without an empty line', raw: ['data: {"choices":[{"delta":{"content":"end"},"finish_reason":"stop"}]}\ndata:[DONE]'], text: 'end' },
  { name: 'an answer that was too long', raw: data(delta({ content: 'and so' }, 'length'), '[DONE]'), text: 'and so', stop: 'length' },
  { name: 'an answer that was held back', raw: data(delta({}, 'content_filter'), '[DONE]'), stop: 'declined' }
];
for (const odd of ODD) test(`openai-chat, as it is really sent: ${odd.name}`, async () => {
  server.next({ raw: odd.raw, type: odd.type });
  const { end, text, thought } = await hear(asking());
  assert.equal(text, odd.text ?? '');
  assert.equal(thought, odd.thought ?? '');
  assert.deepEqual(end.answer.calls.map(({ name, input }) => [name, input]), odd.calls ?? []);
  assert.equal(end.stop, odd.stop ?? 'done');
  assert.equal(end.usage?.input, odd.usage);
  assert.ok(end.answer.calls.every(({ id }) => id), 'every call has an id');
  assert.equal(new Set(end.answer.calls.map(({ id }) => id)).size, end.answer.calls.length, 'and one of its own');
});

test('a character cut in two between pieces is one character', async () => {
  const bytes = new TextEncoder().encode(data(delta({ content: '价格：12€ 🐭' }), delta({}, 'stop'), '[DONE]').join(''));
  server.next({ raw: Array.from({ length: Math.ceil(bytes.length / 3) }, (_, i) => bytes.slice(i * 3, i * 3 + 3)) });
  assert.equal((await hear(asking())).text, '价格：12€ 🐭');
});

test('fields only the provider knows go back as they came', async () => {
  server.next({ raw: data(delta({ role: 'assistant', content: null, reasoning_content: 'one ' }), delta({ reasoning_content: 'two', tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'look', arguments: '{"page":1}' }, extra_content: { google: { thought_signature: 'SIG' } } }] }), delta({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'ENC', index: 0 }] }, 'tool_calls'), '[DONE]') }, { text: 'done' });
  const { answer } = (await hear(asking())).end;
  await hear(asking({ messages: [{ role: 'person', text: 'Hello' }, answer, { role: 'results', results: [{ id: 'a', name: 'look', text: 'seen' }] }] }));
  const sent = (server.asked.at(-1)!.body.messages as Record<string, unknown>[])[2];
  assert.equal(sent.reasoning_content, 'one two');
  assert.deepEqual(sent.reasoning_details, [{ type: 'reasoning.encrypted', data: 'ENC', index: 0 }]);
  assert.deepEqual((sent.tool_calls as Record<string, unknown>[])[0].extra_content, { google: { thought_signature: 'SIG' } });
});

test('arguments nobody can read are kept as they were written, and nothing is guessed', async () => {
  server.next({ raw: data(delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'look', arguments: '{"page": 1' } }] }, 'tool_calls'), '[DONE]') });
  const [call] = (await hear(asking())).end.answer.calls;
  assert.equal(call.broken, '{"page": 1');
  assert.deepEqual(call.input, {});
});

test('anthropic: a server that gives a call whole at its beginning, and one that does not stream', async () => {
  const event = (type: string, more: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  server.next({ raw: [event('message_start', { message: { usage: { input_tokens: 10, cache_read_input_tokens: 90 } } }), event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 't1', name: 'look', input: { page: 4 } } }), event('content_block_stop', { index: 0 }), event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }), event('message_stop', {})] });
  const whole = (await hear(asking({ connection: connection('anthropic') }))).end;
  assert.deepEqual(whole.answer.calls.map(({ input }) => input), [{ page: 4 }]);
  assert.equal(whole.stop, 'calls');
  assert.deepEqual(whole.usage, { input: 100, output: 5, cached: 90 });
  server.next({ type: 'application/json', raw: [JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'At once' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 2 } })] });
  assert.equal((await hear(asking({ connection: connection('anthropic') }))).text, 'At once');
});

test('what one server refuses is left out for it from then on', async () => {
  const ask = asking({ model: 'old-server' });
  server.next({ error: { status: 400, body: { error: { message: 'Unrecognized request argument supplied: stream_options' } } } }, { text: 'a' }, { text: 'b' });
  const before = server.asked.length;
  assert.equal((await hear(ask)).text, 'a');
  assert.equal((await hear(ask)).text, 'b');
  assert.deepEqual(server.asked.slice(before).map(({ body }) => 'stream_options' in body), [true, false, false]);
  server.next({ error: { status: 400, body: { error: { message: "Function tools with reasoning_effort are not supported for gpt-5.6-sol in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.", param: 'reasoning_effort' } } } }, { text: 'c' });
  assert.equal((await hear(asking({ model: 'thinks-by-default' }))).text, 'c');
  assert.equal(server.asked.at(-1)!.body.reasoning_effort, 'none');
  server.next({ error: { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: 16384 > 8192, which is the maximum allowed number of output tokens for this model' } } } }, { text: 'd' });
  assert.equal((await hear(asking({ model: 'short', connection: connection('anthropic') }))).text, 'd');
  assert.equal(server.asked.at(-1)!.body.max_tokens, 8192);
});

test('schemas are sent in words every model understands, and one provider gets what only it wants', async () => {
  const tool: ToolSpec = { name: 'odd', inputSchema: { $schema: 'x', type: 'object', additionalProperties: false, $defs: { node: { type: 'object', properties: { next: { $ref: '#/$defs/node' }, kind: { const: 'n' } } } }, properties: { one: { oneOf: [{ type: 'string' }, { type: ['integer', 'null'], exclusiveMinimum: 0 }] }, node: { $ref: '#/$defs/node' }, title: { type: 'string', title: 'T' } } } };
  server.next({ text: 'ok' });
  await hear(asking({ tools: [tool], connection: connection('openai-chat', { provider: 'moonshot' }) }));
  const sent = (server.asked.at(-1)!.body.tools as { function: { strict?: boolean; parameters: { properties: Record<string, unknown> } } }[])[0].function;
  assert.equal(sent.strict, false);
  assert.doesNotMatch(JSON.stringify(sent.parameters), /\$ref|\$defs|\$schema|oneOf|additionalProperties|exclusiveMinimum|const/);
  assert.deepEqual(sent.parameters.properties.one, { anyOf: [{ type: 'string' }, { type: 'integer' }] });
  assert.ok('title' in sent.parameters.properties, 'a field that is called title stays');
  server.next({ text: 'ok' });
  await hear(asking({ connection: connection('openai-chat', { provider: 'volcengine' }) }));
  assert.equal(server.asked.at(-1)!.body.max_tokens, 32_768);
});

/** What gateways in front of a provider send with status 200, in a form of their own, and what it means. */
const OWN_WORDS: [name: string, raw: string[], reason: string, words: RegExp][] = [
  ['money, as one object', [JSON.stringify({ success: false, message: '余额不足，请充值' })], 'NO_CREDIT', /余额不足/],
  ['a key, with a code', [JSON.stringify({ success: false, code: 401, message: 'Not logged in' })], 'KEY_REFUSED', /Not logged in/],
  ['something no word of ours fits', [JSON.stringify({ success: false, message: 'This plan has no access after 6 pm' })], 'NOT_TAKEN', /no access after 6 pm/],
  ['in the stream, with its end', ['data: {"success":false,"message":"This plan has no access after 6 pm"}\n\n', 'data: [DONE]\n\n'], 'NOT_TAKEN', /no access after 6 pm/],
  ['a list of errors', [JSON.stringify({ success: false, result: null, errors: [{ code: 7003, message: 'No such model: x' }] })], 'MODEL_GONE', /No such model/],
  ['a code and words alone', [JSON.stringify({ code: 50010, msg: 'Account frozen by the operator', data: null })], 'NOT_TAKEN', /frozen by the operator/],
  ['after the first words', ['data: {"choices":[{"index":0,"delta":{"content":"We"}}]}\n\n', 'data: {"success":false,"message":"令牌额度已用尽"}\n\n'], 'NO_CREDIT', /令牌额度/]
];
for (const api of ['openai-chat', 'openai-responses', 'anthropic'] as const) for (const [name, raw, reason, words] of OWN_WORDS) {
  if (api !== 'openai-chat' && name === 'after the first words') continue;
  test(`${api}: a refusal with status 200 is told in the words of the provider: ${name}`, async () => {
    const before = server.asked.length;
    server.next({ raw, type: raw[0].startsWith('data:') ? undefined : 'application/json' });
    const problem = await refusal(asking({ connection: connection(api) }));
    assert.deepEqual([problem.reason, words.test(problem.message)], [reason, true], problem.message);
    assert.equal(server.asked.length - before, 1, 'a no is not asked for again');
  });
}

test('refusals inside an answer, a page instead of one, and no provider at all', async () => {
  server.next({ raw: data(delta({ content: 'a' }), { error: { code: 402, message: 'Insufficient credits' } }) });
  assert.equal((await refusal(asking())).reason, 'NO_CREDIT');
  server.next({ type: 'text/html', raw: ['<!doctype html><title>Welcome</title>'] });
  assert.equal((await refusal(asking())).reason, 'WRONG_ADDRESS');
  server.next({ raw: ['event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'] }, { text: 'again' });
  assert.equal((await hear(asking({ connection: connection('anthropic') }))).text, 'again');
  server.next({ raw: data(delta({ content: 'x' }, 'network_error')) }, { text: 'y' });
  assert.equal((await hear(asking())).end.answer.text, 'y');
  const nobody = await refusal(asking({ connection: connection('openai-chat', { baseUrl: 'http://127.0.0.1:9/v1' }) }));
  assert.equal(nobody.reason, 'NOT_REACHED');
  assert.match(nobody.message, /127\.0\.0\.1:9 was not reached/);
});
