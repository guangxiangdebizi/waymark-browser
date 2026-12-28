import { finishProblem, httpTransport, noEndpoint, numberAt, pickStrict, ProviderError, stringAt, toolCallProblem, type FinishReason, type ModelProvider, type ModelReply, type ModelRequest, type ToolCall, type Transport, type UsageExtract, type WireRequest, type WireResponse } from './types.js';

/**
 * OpenAI-compatible Chat Completions (DeepSeek). Field names checked against the DeepSeek API reference
 * (https://api-docs.deepseek.com/api/create-chat-completion, read 2026-12-20): response id, model, created,
 * system_fingerprint, choices[].message.{content, reasoning_content, tool_calls[].{id, type, function.{name, arguments}}},
 * choices[].finish_reason (stop | length | content_filter | tool_calls | insufficient_system_resource | aborted) and
 * usage.{prompt_tokens, completion_tokens, total_tokens, prompt_cache_hit_tokens, prompt_cache_miss_tokens,
 * prompt_tokens_details.cached_tokens, completion_tokens_details.reasoning_tokens}; prompt_tokens equals
 * prompt_cache_hit_tokens + prompt_cache_miss_tokens. In thinking mode with tools, reasoning_content of every earlier
 * turn must be sent back (DeepSeek thinking-mode guide), so it travels in providerState (memory only, never the ledger).
 */

export const CHAT_USAGE_WHITELIST = [
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
  'prompt_tokens_details.cached_tokens', 'completion_tokens_details.reasoning_tokens'
] as const;

export interface ChatOptions {
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
  /** DeepSeek thinking switch: omitted means the provider default (thinking enabled). */
  thinking?: 'enabled' | 'disabled';
  transport?: Transport;
}

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);
const FINISH: Record<string, FinishReason> = { tool_calls: 'tool_calls', stop: 'stop', length: 'length', content_filter: 'content_filter' };

export function encodeChatMessages(request: ModelRequest): unknown[] {
  return [{ role: 'system', content: request.system }, ...request.transcript.map(item => {
    if (item.role === 'user') return { role: 'user', content: item.content };
    if (item.role === 'tool') return { role: 'tool', tool_call_id: item.callId, content: item.content };
    const reasoning = (item.providerState as { reasoning_content?: string } | undefined)?.reasoning_content;
    return {
      role: 'assistant', content: item.text || null,
      ...(item.toolCalls.length ? { tool_calls: item.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.argumentsText } })) } : {}),
      ...(reasoning !== undefined ? { reasoning_content: reasoning } : {})
    };
  })];
}

/** A failed or malformed response still carries what it can: usage (billed or not) and the response metadata. */
function failure(kind: ProviderError['kind'], message: string, status: number, retryable: boolean, body: any): ProviderError {
  const error = new ProviderError(kind, message, status, retryable);
  if (body && typeof body === 'object') {
    error.usageRaw = body.usage;
    const created = numberAt(body, 'created');
    error.meta = { response_id: stringAt(body, 'id'), model_reported: stringAt(body, 'model'), system_fingerprint: stringAt(body, 'system_fingerprint'), service_tier: stringAt(body, 'service_tier'), created_at: created !== undefined ? new Date(created * 1000).toISOString() : null };
  }
  return error;
}

export function decodeChatBody(response: WireResponse): { reply: ModelReply; usageRaw: unknown } {
  let body: any;
  try { body = JSON.parse(response.bodyText); } catch { body = undefined; }
  if (response.status !== 200) throw failure('http', `HTTP ${response.status}`, response.status, RETRYABLE_STATUS.has(response.status), body);
  if (body === undefined) throw new ProviderError('stream_cut', 'HTTP 200 body is not complete JSON', 200);
  const choice = body?.choices?.[0];
  if (!choice?.message) throw failure('decode', 'response has no choices[0].message', 200, true, body);
  const finishRaw = stringAt(choice, 'finish_reason');
  // Protocol turns.incomplete_reply: calls of a reply that stopped for length, a filter, lack of resources or no reason
  // at all are not executed.
  const calls: any[] = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : choice.message.tool_calls == null ? [] : [null];
  const runnable = finishRaw === 'tool_calls' || finishRaw === 'stop';
  // Review r7 §5 row 2: the calls of a reply that may run are taken only when every one is well formed.
  const problem = runnable ? toolCallProblem(calls.map((c: any) => ({ id: c?.id, type: c?.type, name: c?.function?.name, args: c?.function?.arguments })), 'function') ?? finishProblem(finishRaw, calls.length) : null;
  if (problem) { const error = failure('decode', problem, 200, false, body); throw error; }
  const toolCalls: ToolCall[] = runnable ? calls.map((call: any) => ({ id: call.id as string, name: call.function.name as string, argumentsText: call.function.arguments as string })) : [];
  const created = numberAt(body, 'created');
  const reasoning = stringAt(choice.message, 'reasoning_content');
  return {
    reply: {
      text: stringAt(choice.message, 'content') ?? '', toolCalls,
      finish: (finishRaw ? FINISH[finishRaw] : undefined) ?? 'other',
      ...(reasoning !== null ? { providerState: { reasoning_content: reasoning } } : {}),
      meta: {
        response_id: stringAt(body, 'id'), model_reported: stringAt(body, 'model'), system_fingerprint: stringAt(body, 'system_fingerprint'),
        service_tier: stringAt(body, 'service_tier'), created_at: created !== undefined ? new Date(created * 1000).toISOString() : null, finish_detail: finishRaw, dropped_tool_calls: calls.length - toolCalls.length,
        response_ids: response.headers ?? {}
      }
    },
    usageRaw: body.usage
  };
}

/** Conservation rules (review r5 §4.2) over whitelisted Chat Completions usage fields. */
export function chatUsageFrom(fields: Record<string, number>, bad: string[]): UsageExtract {
  const notes: string[] = [];
  const result = (validity: UsageExtract['validity'], tokens: UsageExtract['tokens'] = null): UsageExtract => ({ fields, bad, tokens, reasoning_tokens: fields['completion_tokens_details.reasoning_tokens'] ?? null, validity, writes: 'not_applicable', notes });
  if (bad.length) { notes.push(`not non-negative whole numbers: ${bad.join(', ')}`); return result('invalid'); }
  const prompt = fields.prompt_tokens, out = fields.completion_tokens, total = fields.total_tokens, cached = fields['prompt_tokens_details.cached_tokens'], reasoning = fields['completion_tokens_details.reasoning_tokens'];
  let hit = fields.prompt_cache_hit_tokens, miss = fields.prompt_cache_miss_tokens;
  if (prompt === undefined || out === undefined) { if (Object.keys(fields).length) notes.push('prompt_tokens or completion_tokens missing: not priceable'); return result('incomplete'); }
  if (hit === undefined && miss === undefined && cached !== undefined) {
    hit = cached; miss = prompt - cached;
    notes.push('cache split taken from prompt_tokens_details.cached_tokens (miss = prompt_tokens - cached_tokens)');
  }
  if (hit === undefined || miss === undefined) { notes.push('no cache split (prompt_cache_hit_tokens and prompt_cache_miss_tokens): not priceable'); return result('incomplete'); }
  const broken = [
    ...(miss < 0 || hit + miss !== prompt ? [`prompt_cache_hit_tokens ${hit} + prompt_cache_miss_tokens ${miss} != prompt_tokens ${prompt}`] : []),
    ...(cached !== undefined && cached !== hit ? [`prompt_tokens_details.cached_tokens ${cached} != prompt_cache_hit_tokens ${hit}`] : []),
    ...(total !== undefined && total !== prompt + out ? [`total_tokens ${total} != prompt_tokens ${prompt} + completion_tokens ${out}`] : []),
    ...(reasoning !== undefined && reasoning > out ? [`reasoning_tokens ${reasoning} > completion_tokens ${out}`] : [])
  ];
  notes.push(...broken);
  if (broken.length) return result('invalid');
  return result('complete', { input_plain: miss, input_cache_hit: hit, input_cache_write_30m: 0, input_cache_write_12h: 0, output: out, input_total: prompt });
}

export function extractChatUsage(usageRaw: unknown): UsageExtract {
  const { fields, bad } = pickStrict(usageRaw, CHAT_USAGE_WHITELIST);
  return chatUsageFrom(fields, bad);
}

export class OpenAIChatProvider implements ModelProvider {
  readonly kind = 'openai-chat' as const;
  readonly synthetic = false;
  readonly model: string;
  readonly send: Transport;
  private readonly url: string;

  /** Review r7 §5 row 2: no default endpoint or key variable; without both (and no injected transport) nothing is sent. */
  constructor(private readonly options: ChatOptions) {
    this.model = options.model;
    this.url = options.baseUrl ? `${options.baseUrl.replace(/\/$/, '')}/chat/completions` : 'unset:no-endpoint';
    this.send = options.transport ?? (options.baseUrl && options.apiKeyEnv ? httpTransport(options.apiKeyEnv, options.timeoutMs ?? 180_000) : noEndpoint('openai-chat'));
  }

  encode(request: ModelRequest): WireRequest {
    const body = {
      model: this.model, messages: encodeChatMessages(request), stream: false, tool_choice: 'auto',
      tools: request.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
      ...(request.sampling.temperature !== undefined ? { temperature: request.sampling.temperature } : {}),
      ...(request.sampling.maxOutputTokens !== undefined ? { max_tokens: request.sampling.maxOutputTokens } : {}),
      ...(this.options.thinking ? { thinking: { type: this.options.thinking } } : {})
    };
    return { url: this.url, body: JSON.stringify(body) };
  }

  decode(response: WireResponse) { return decodeChatBody(response); }
  extractUsage(usageRaw: unknown) { return extractChatUsage(usageRaw); }
}
