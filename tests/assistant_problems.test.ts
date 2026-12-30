import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { modelsFrom, testConnection, usualModels } from '../src/assistant/clients/models.js';
import { helpsFor, problemOf } from '../src/assistant/clients/problems.js';
import type { Connection } from '../src/assistant/types.js';
import { startModelServer, type ModelServer } from './fixtures/modelServer.js';

/** What a refusal means, which models there are, and whether a connection really works. */

let server: ModelServer;
before(async () => { server = await startModelServer(); });
after(() => server.close());

const KEY = 'sk-invented-0123456789abcdef';
const connection = (more: Partial<Connection> = {}): Connection => ({ api: 'openai-chat', baseUrl: `${server.url}/v1`, key: KEY, headers: {}, provider: 'other', name: 'Stand-in', ...more });

/** Refusals as the vendors write them, and what a person is told. No status: it came inside an answer that began well. */
const REFUSALS: [provider: string, status: number | undefined, body: unknown, reason: string][] = [
  ['openai', 401, { error: { message: `Incorrect API key provided: ${KEY}. You can find your API key at https://platform.openai.com`, type: 'invalid_request_error', code: 'invalid_api_key' } }, 'KEY_REFUSED'],
  ['openai', 403, { error: { message: 'Country, region, or territory not supported', code: 'unsupported_country_region_territory' } }, 'NOT_SERVED_HERE'],
  ['openai', 404, { error: { message: 'The model `x` does not exist or you do not have access to it.', code: 'model_not_found' } }, 'MODEL_GONE'],
  ['openai', 429, { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'credit_balance_exhausted' } }, 'NO_CREDIT'],
  ['openai', 429, { error: { message: 'Rate limit reached for x in organization y on tokens per min (TPM)', code: 'rate_limit_exceeded' } }, 'TOO_FAST'],
  ['openai', 400, { error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.", code: 'context_length_exceeded' } }, 'TOO_LONG'],
  ['openai', 503, { error: { message: 'The server is currently overloaded', code: 'server_is_overloaded' } }, 'PROVIDER_DOWN'],
  ['openai', 404, { error: { message: 'This model is only supported in v1/responses and not in v1/chat/completions.' } }, 'MODEL_GONE'],
  ['anthropic', 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'KEY_REFUSED'],
  ['anthropic', 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }, 'NO_CREDIT'],
  ['anthropic', 429, { type: 'error', error: { type: 'rate_limit_error', message: 'spend', details: { error_code: 'enforced_spend_limit_reached' } } }, 'NO_CREDIT'],
  ['anthropic', 400, { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } }, 'TOO_LONG'],
  ['anthropic', 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'PROVIDER_DOWN'],
  ['gemini', 400, [{ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }], 'KEY_REFUSED'],
  ['gemini', 400, { error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } }, 'NOT_SERVED_HERE'],
  ['gemini', 402, { error: { code: 402, message: 'Prepaid credits are used up', status: 'RESOURCE_EXHAUSTED' } }, 'NO_CREDIT'],
  ['gemini', 429, { error: { code: 429, message: 'Resource has been exhausted', status: 'RESOURCE_EXHAUSTED' } }, 'TOO_FAST'],
  ['deepseek', 402, { error: { message: 'Insufficient Balance', type: 'unknown_error', code: 'invalid_request_error' } }, 'NO_CREDIT'],
  ['qwen', 429, { error: { message: 'You exceeded your current quota, please check your plan and billing details.', code: 'insufficient_quota' } }, 'TOO_FAST'],
  ['qwen', 400, { error: { message: 'Access denied, please make sure your account is in good standing.', code: 'Arrearage' } }, 'NO_CREDIT'],
  ['moonshot', 429, { error: { message: 'Your account is suspended, please check your plan', type: 'exceeded_current_quota_error' } }, 'NO_CREDIT'],
  ['moonshot', 429, { error: { message: 'The engine is currently overloaded, please try again later', type: 'engine_overloaded_error' } }, 'PROVIDER_DOWN'],
  ['zhipu', 429, { error: { code: '1113', message: '您的账户已欠费，请充值后重试。' } }, 'NO_CREDIT'],
  ['zhipu', 429, { error: { code: '1302', message: '您当前使用该API的并发数过高' } }, 'TOO_FAST'],
  ['zhipu', 400, { error: { code: '1211', message: '模型不存在，请检查模型代码。' } }, 'MODEL_GONE'],
  ['minimax', undefined, { base_resp: { status_code: 1008, status_msg: 'insufficient balance' } }, 'NO_CREDIT'],
  ['volcengine', 403, { error: { code: 'AccountOverdueError', message: 'The request failed because your account has an overdue balance.' } }, 'NO_CREDIT'],
  ['volcengine', 404, { error: { code: 'InvalidEndpointOrModel.NotFound', message: 'The model or endpoint x does not exist or you do not have access to it.' } }, 'MODEL_GONE'],
  ['siliconflow', 401, '"Invalid token"', 'KEY_REFUSED'],
  ['siliconflow', 400, { code: 20012, message: 'Model does not exist. Please check it carefully.', data: null }, 'MODEL_GONE'],
  ['openrouter', 402, { error: { code: 402, message: 'wait', metadata: { limit_source: 'openrouter_in_flight_budget' } } }, 'TOO_FAST'],
  ['openrouter', 404, { error: { code: 404, message: 'No endpoints found that support tool use.' } }, 'NO_TOOLS'],
  ['openrouter', undefined, { error: { code: 502, message: 'Provider returned error', metadata: { raw: 'upstream overloaded' } }, choices: [{ finish_reason: 'error' }] }, 'PROVIDER_DOWN'],
  ['groq', 400, { error: { message: 'blocked', code: 'blocked_api_access' } }, 'NO_CREDIT'],
  ['mistral', 400, { object: 'error', message: 'Invalid model: x', type: 'invalid_model', code: '1500' }, 'MODEL_GONE'],
  ['mistral', 422, { detail: [{ loc: ['body'], msg: 'field required' }] }, 'NOT_TAKEN'],
  ['ollama', 400, { error: 'registry.ollama.ai/library/x does not support tools' }, 'NO_TOOLS'],
  ['ollama', 404, { error: "model 'x' not found" }, 'MODEL_GONE'],
  ['other', 503, { error: { message: '当前分组 default 下对于模型 x 无可用渠道', type: 'new_api_error' } }, 'MODEL_GONE'],
  ['other', 401, { error: { message: '无效的令牌', type: 'new_api_error' } }, 'KEY_REFUSED'],
  ['other', 403, { error: { message: '用户额度不足, 剩余额度: ＄0.000000' } }, 'NO_CREDIT'],
  ['other', 404, '<!DOCTYPE html><html><body>Not Found</body></html>', 'WRONG_ADDRESS'],
  ['other', 403, '<!DOCTYPE html><html><title>Just a moment...</title></html>', 'WRONG_ADDRESS'],
  ['other', 401, '<html><title>Sign in</title></html>', 'WRONG_ADDRESS'],
  ['other', 502, '<html>Bad gateway</html>', 'PROVIDER_DOWN'],
  ['other', 418, '', 'NOT_TAKEN']
];
for (const [provider, status, body, reason] of REFUSALS) test(`${provider} answers ${status ?? 'in the middle'}: ${reason} (${JSON.stringify(body).slice(0, 60)})`, () => {
  const problem = problemOf(connection({ provider, name: provider }), status, typeof body === 'string' ? body : JSON.stringify(body));
  assert.equal(problem.reason, reason, problem.message);
  assert.ok(!problem.message.includes(KEY), 'a key the provider repeats is not shown');
  assert.ok(problem.message.startsWith(`${provider}: `));
});

test('a refusal comes with what a person can do about it', () => {
  assert.deepEqual(helpsFor('NO_CREDIT', 'deepseek'), [{ do: 'open', what: 'credit', href: 'https://platform.deepseek.com/top_up' }, { do: 'model' }]);
  assert.deepEqual(helpsFor('NO_CREDIT', 'groq')[0], { do: 'open', what: 'credit', href: 'https://console.groq.com/keys' });
  assert.deepEqual(helpsFor('KEY_REFUSED', 'other'), [{ do: 'edit' }]);
});

test('lists of models are read in every form, without those that cannot hold a conversation', () => {
  const read = (body: unknown) => modelsFrom(body).map(({ id, context, tools }) => [id, context, tools]);
  assert.deepEqual(read({ data: [{ id: 'chat-1', context_window: 1048576 }, { id: 'text-embedding-3', context_window: 8000 }, { id: 'whisper-large-v3' }] }), [['chat-1', 1048576, undefined]]);
  assert.deepEqual(read({ models: [{ name: 'models/gem-1', displayName: 'Gem', inputTokenLimit: 1000, supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed-1', supportedGenerationMethods: ['embedContent'] }] }), [['gem-1', 1000, undefined]]);
  assert.deepEqual(read({ output: { models: [{ model: 'qw-1', name: 'Qw 1', capabilities: ['TG'], features: ['function-calling'], model_info: { context_window: 262144 } }, { model: 'qw-old', capabilities: ['TG'], features: ['cache'] }] } }), [['qw-1', 262144, true], ['qw-old', undefined, false]]);
  assert.deepEqual(read([{ id: 'mi-1', max_context_length: 128000, capabilities: { completion_chat: true, function_calling: true } }, { id: 'mi-embed', capabilities: { completion_chat: false } }]), [['mi-1', 128000, true]]);
  assert.deepEqual(read({ data: [{ id: 'a/or-1', context_length: 5, supported_parameters: ['tools', 'top_p'], architecture: { output_modalities: ['text'] } }, { id: 'a/or-2', supported_parameters: ['top_p'], architecture: { output_modalities: ['text'] } }, { id: 'a/pic', architecture: { output_modalities: ['image'] } }] }), [['a/or-1', 5, true], ['a/or-2', undefined, false]]);
  assert.deepEqual(read({ models: [{ type: 'llm', key: 'lm-1', max_context_length: 131072, loaded_instances: [{ id: 'x', config: { context_length: 8192 } }], capabilities: { vision: false, trained_for_tool_use: true } }, { type: 'embedding', key: 'nomic' }] }), [['lm-1', 8192, true]]);
  assert.deepEqual(read({ models: [{ name: 'llama3.3:8b', model: 'llama3.3:8b', details: {} }] }), [['llama3.3:8b', undefined, undefined]]);
  assert.deepEqual(read('<html>'), []);
});

test('without a name the model for everything is taken, the newest of those that call tools', () => {
  const order = (...models: Parameters<typeof usualModels>[0]) => usualModels(models).map(({ id }) => id);
  assert.deepEqual(order({ id: 'x-coder', created: 9 }, { id: 'x-2-20261201', created: 8 }, { id: 'x-2', created: 7 }, { id: 'x-1', created: 1 }, { id: 'x-3', tools: false, created: 10 }), ['x-2', 'x-1', 'x-2-20261201', 'x-coder', 'x-3']);
});

test('a connection is tried for real: its model, its tools, its list, its key and its address', async () => {
  const ask = (more: Partial<Connection & { sure: boolean }> = {}, model: string | null = null) => testConnection({ ...connection(), ...more }, model, fetch, new AbortController().signal, 3000);
  server.think(({ tools }) => tools.length ? { calls: [{ name: 'waymark_ping', input: { word: 'ping' } }] } : { text: 'ok' });
  server.list = { data: [{ id: 'old', created: 1 }, { id: 'new', created: 2, context_window: 64000 }] };
  const good = await ask();
  assert.ok(good.ok);
  assert.deepEqual([good.model, good.tools, good.models.length], ['new', true, 2]);
  assert.ok(good.ms >= 0);

  server.think(({ tools }) => tools.length ? { error: { status: 400, body: { error: 'library/x does not support tools' } } } : { text: 'ok' });
  const talks = await ask({}, 'old');
  assert.ok(talks.ok && talks.tools === false, 'it can talk and not do');

  // Words are no refusal: many models that call tools answer such a question now and then with "pong".
  server.think(({ tools }, turn) => tools.length && turn ? { calls: [{ name: 'waymark_ping' }] } : { text: 'pong' });
  const second = await ask({}, 'old');
  assert.ok(second.ok && second.tools === true, 'it is asked once more');
  server.think(() => ({ text: 'pong' }));
  const asked = server.asked.length, unknown = await ask({}, 'old');
  assert.ok(unknown.ok && unknown.tools === undefined, 'nobody has said that it cannot');
  assert.equal(server.asked.length - asked, 2, 'and no more than once');

  server.think(({ body }) => body.model === 'new' ? { error: { status: 404, body: { error: { message: 'The model `new` does not exist or you do not have access to it.' } } } } : { calls: [{ name: 'waymark_ping' }] });
  const allowed = await ask();
  assert.ok(allowed.ok && allowed.model === 'old', 'a model that is listed and not allowed is passed over');
  const named = await ask({}, 'new');
  assert.ok(!named.ok && named.reason === 'MODEL_GONE' && named.helps[0].do === 'model', 'but not one that was named');

  server.think(() => ({ calls: [{ name: 'waymark_ping' }] }));
  const nowhere = await ask({ baseUrl: `${server.url}/proxy`, sure: false });
  assert.ok(!nowhere.ok && nowhere.reason === 'WRONG_ADDRESS', 'nothing answers below that path');
  const found = await ask({ baseUrl: server.url, sure: false }, 'old');
  assert.ok(found.ok && found.baseUrl === `${server.url}/v1`, 'the version that was missing is found');

  server.key = 'another';
  const wrong = await ask();
  server.key = undefined;
  assert.ok(!wrong.ok && wrong.reason === 'KEY_REFUSED' && !wrong.message.includes(KEY));

  server.list = undefined;
  const one = await ask();
  assert.ok(one.ok && one.model === 'default', 'a program with one model takes any name');
  server.think(() => ({ error: { status: 400, body: { error: { message: 'Model does not exist. Please check it carefully.' } } } }));
  const nameless = await ask();
  assert.ok(!nameless.ok && nameless.reason === 'MODEL_GONE' && /has to be named/.test(nameless.message));
});
