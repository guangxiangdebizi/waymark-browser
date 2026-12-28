import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { decodeChatBody, extractChatUsage, OpenAIChatProvider } from '../providers/openaiChat.js';
import { decodeResponsesBody, extractResponsesUsage, OpenAIResponsesProvider } from '../providers/openaiResponses.js';
import { ProviderError, type ModelRequest } from '../providers/types.js';
import { costOf } from '../costs.js';
import { loadPriceTable } from '../prices.js';

const prices = loadPriceTable(join(import.meta.dirname, '..', 'prices', '2026-12-20.json'));

/**
 * Recorded-shape fixtures written by hand from the official docs read on 2026-12-20 (no API key on this machine, so no
 * real responses): DeepSeek "Create Chat Completion" example and schema; OpenAI Responses create-method examples
 * (function call, message) and the prompt-caching guide's usage examples. Values are illustrative; names are the docs'.
 */

const DEEPSEEK_TOOL_CALL = {
  id: 'chatcmpl-ds-1', object: 'chat.completion', created: 1793084842, model: 'deepseek-flash', system_fingerprint: 'e72d3c7f663d3e1383b00b3884cb4501',
  choices: [{ index: 0, logprobs: null, finish_reason: 'tool_calls', message: { role: 'assistant', content: '', reasoning_content: 'The form needs the name first.', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'act', arguments: '{"kind":"fill","ref":"e5","value":"Ada Quist"}' } }] } }],
  usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, prompt_tokens_details: { cached_tokens: 1024 }, prompt_cache_hit_tokens: 1024, prompt_cache_miss_tokens: 176, completion_tokens_details: { reasoning_tokens: 52 } }
};

const DEEPSEEK_DOC_EXAMPLE_USAGE = { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18, prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 7 };

const OPENAI_FUNCTION_CALL = {
  id: 'resp_67ca09c5efe0819096d0511c92b8c890096610f474011cc0', object: 'response', created_at: 1741294021, status: 'completed', error: null, incomplete_details: null,
  model: 'gpt-6.1-terra', service_tier: 'default',
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'gAAAA-opaque' },
    { type: 'function_call', id: 'fc_67ca09c6bedc8190a7abfec07b1a1332096610f474011cc0', call_id: 'call_unLAR8MvFNptuiZK6K6HCy5k', name: 'snapshot', arguments: '{}', status: 'completed' }
  ],
  usage: { input_tokens: 12000, input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 } }, output_tokens: 23, output_tokens_details: { reasoning_tokens: 9 }, total_tokens: 12023 }
};

const OPENAI_MESSAGE_INCOMPLETE = {
  id: 'resp_2', object: 'response', created_at: 1741476777, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, model: 'gpt-6.1-terra',
  output: [{ type: 'message', id: 'msg_1', status: 'incomplete', role: 'assistant', content: [{ type: 'output_text', text: 'The tracking code is', annotations: [], logprobs: [] }] }],
  usage: { input_tokens: 291, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 23, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 314 }
};

const request = (transcript: ModelRequest['transcript']): ModelRequest => ({ system: 'SYS', transcript, tools: [{ name: 'act', description: 'Act.', parameters: { type: 'object', properties: {} } }], sampling: { maxOutputTokens: 512 } });

test('chat completions (DeepSeek): tool calls, finish reason, whitelisted usage and reasoning_content sent back', () => {
  const { reply, usageRaw } = decodeChatBody({ status: 200, bodyText: JSON.stringify(DEEPSEEK_TOOL_CALL) });
  assert.deepEqual(reply.toolCalls, [{ id: 'call_0', name: 'act', argumentsText: '{"kind":"fill","ref":"e5","value":"Ada Quist"}' }]);
  assert.equal(reply.finish, 'tool_calls');
  assert.deepEqual(reply.meta, { response_id: 'chatcmpl-ds-1', model_reported: 'deepseek-flash', system_fingerprint: 'e72d3c7f663d3e1383b00b3884cb4501', service_tier: null, created_at: new Date(1793084842 * 1000).toISOString(), finish_detail: 'tool_calls', dropped_tool_calls: 0, response_ids: {} });
  const usage = extractChatUsage(usageRaw);
  assert.deepEqual(usage.tokens, { input_plain: 176, input_cache_hit: 1024, input_cache_write_30m: 0, input_cache_write_12h: 0, output: 80, input_total: 1200 });
  assert.equal(usage.reasoning_tokens, 52, 'reasoning is inside completion_tokens and is not added again');
  assert.deepEqual(usage.notes, []);
  assert.deepEqual(extractChatUsage(DEEPSEEK_DOC_EXAMPLE_USAGE).tokens, { input_plain: 7, input_cache_hit: 0, input_cache_write_30m: 0, input_cache_write_12h: 0, output: 11, input_total: 7 });
  const provider = new OpenAIChatProvider({ model: 'deepseek-flash', thinking: 'enabled', transport: async () => { throw new Error('no network in tests'); } });
  const wire = JSON.parse(provider.encode(request([{ role: 'user', content: 'go' }, { role: 'assistant', text: '', toolCalls: reply.toolCalls, providerState: reply.providerState }, { role: 'tool', callId: 'call_0', name: 'act', content: 'ok' }])).body);
  assert.equal(wire.messages[0].role, 'system');
  assert.equal(wire.messages[2].reasoning_content, 'The form needs the name first.', 'thinking mode with tools requires reasoning_content back');
  assert.deepEqual(wire.messages[2].tool_calls[0], { id: 'call_0', type: 'function', function: { name: 'act', arguments: '{"kind":"fill","ref":"e5","value":"Ada Quist"}' } });
  assert.deepEqual(wire.messages[3], { role: 'tool', tool_call_id: 'call_0', content: 'ok' });
  assert.deepEqual([wire.max_tokens, wire.thinking, wire.stream, wire.tools[0].type], [512, { type: 'enabled' }, false, 'function']);
});

test('chat completions: derived cache split is noted, inconsistent or partial usage is not priced, errors are typed', () => {
  const derived = extractChatUsage({ prompt_tokens: 100, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 40 } });
  assert.deepEqual([derived.tokens?.input_cache_hit, derived.tokens?.input_plain], [40, 60]);
  assert.match(derived.notes.join(), /cached_tokens/);
  const inconsistent = extractChatUsage({ prompt_tokens: 100, completion_tokens: 3, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 80 });
  assert.deepEqual([inconsistent.validity, inconsistent.tokens], ['invalid', null], 'review r5 §7: conflicting usage is not priced, not just noted');
  assert.match(inconsistent.notes.join(), /!= prompt_tokens/);
  assert.equal(extractChatUsage({ prompt_tokens: 100 }).tokens, null);
  assert.throws(() => decodeChatBody({ status: 429, bodyText: '{}' }), (err: ProviderError) => err.kind === 'http' && err.retryable);
  assert.throws(() => decodeChatBody({ status: 400, bodyText: '{}' }), (err: ProviderError) => err.kind === 'http' && !err.retryable);
  assert.throws(() => decodeChatBody({ status: 200, bodyText: JSON.stringify(DEEPSEEK_TOOL_CALL).slice(0, 50) }), (err: ProviderError) => err.kind === 'stream_cut');
  const other = decodeChatBody({ status: 200, bodyText: JSON.stringify({ ...DEEPSEEK_TOOL_CALL, choices: [{ ...DEEPSEEK_TOOL_CALL.choices[0], finish_reason: 'insufficient_system_resource' }] }) });
  assert.deepEqual([other.reply.finish, other.reply.meta.finish_detail], ['other', 'insufficient_system_resource']);
});

test('responses (OpenAI): function calls, cache reads and writes by lifetime, stateless replay of output items', () => {
  const { reply, usageRaw } = decodeResponsesBody({ status: 200, bodyText: JSON.stringify(OPENAI_FUNCTION_CALL) });
  assert.deepEqual(reply.toolCalls, [{ id: 'call_unLAR8MvFNptuiZK6K6HCy5k', name: 'snapshot', argumentsText: '{}' }]);
  assert.equal(reply.finish, 'tool_calls');
  assert.deepEqual([reply.meta.service_tier, reply.meta.response_id], ['default', OPENAI_FUNCTION_CALL.id]);
  const usage = extractResponsesUsage(usageRaw);
  assert.deepEqual(usage.tokens, { input_plain: 1000, input_cache_hit: 4000, input_cache_write_30m: 3000, input_cache_write_12h: 4000, output: 23, input_total: 12000 }, 'ordinary input = 12000 - 4000 - 7000 (prompt-caching guide)');
  assert.equal(usage.reasoning_tokens, 9);
  // Review r5 §7: a missing lifetime split is not filled in from the request's TTL; for a model with write rates the
  // request is usage_incomplete, never priced on a guess.
  const noDetails = extractResponsesUsage({ input_tokens: 15000, input_tokens_details: { cached_tokens: 12000, cache_write_tokens: 3000 }, output_tokens: 1 });
  assert.equal(noDetails.writes, 'ttl_split_missing');
  const costed = costOf({ provider: 'openai-responses', model_requested: 'gpt-6.1-terra', model_reported: 'gpt-6.1-terra', sent_at: '2026-12-20T00:00:00Z', received_at: '2026-12-20T00:00:01Z', provider_created_at: '2026-12-20T00:00:01Z', service_tier: 'default', usage: noDetails.fields }, prices.table);
  assert.deepEqual([costed.cost_status, costed.cost_nano], ['usage_incomplete', null]);
  const noWrites = extractResponsesUsage({ input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1 });
  assert.equal(noWrites.writes, 'count_missing', 'an absent write count is not read as 0');
  assert.equal(extractResponsesUsage({ input_tokens: 10, output_tokens: 1 }).tokens, null, 'without cached_tokens the split is unknown');
  const provider = new OpenAIResponsesProvider({ model: 'gpt-6.1-terra', cacheTtl: '30m', transport: async () => { throw new Error('no network in tests'); } });
  const wire = JSON.parse(provider.encode(request([{ role: 'user', content: 'go' }, { role: 'assistant', text: '', toolCalls: reply.toolCalls, providerState: reply.providerState }, { role: 'tool', callId: reply.toolCalls[0].id, name: 'snapshot', content: 'tree' }])).body);
  assert.equal(wire.instructions, 'SYS');
  assert.deepEqual(wire.input[1], OPENAI_FUNCTION_CALL.output[0], 'reasoning item replayed verbatim');
  assert.deepEqual(wire.input[3], { type: 'function_call_output', call_id: 'call_unLAR8MvFNptuiZK6K6HCy5k', output: 'tree' });
  assert.deepEqual([wire.store, wire.include, wire.max_output_tokens, wire.prompt_cache_options, wire.tools[0].strict], [false, ['reasoning.encrypted_content'], 512, { ttl: '30m' }, false]);
});

test('responses: incomplete replies, failed responses keep their usage for the meter', () => {
  const { reply } = decodeResponsesBody({ status: 200, bodyText: JSON.stringify(OPENAI_MESSAGE_INCOMPLETE) });
  assert.deepEqual([reply.text, reply.finish, reply.meta.finish_detail], ['The tracking code is', 'length', 'max_output_tokens']);
  try {
    decodeResponsesBody({ status: 200, bodyText: JSON.stringify({ ...OPENAI_MESSAGE_INCOMPLETE, status: 'failed', error: { code: 'server_error', message: 'x' } }) });
    assert.fail('expected a failure');
  } catch (err) {
    assert.ok(err instanceof ProviderError);
    assert.equal((err.usageRaw as { input_tokens: number }).input_tokens, 291);
  }
});
