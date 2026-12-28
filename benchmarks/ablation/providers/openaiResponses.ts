import { httpTransport, noEndpoint, numberAt, pickStrict, ProviderError, stringAt, toolCallProblem, type FinishReason, type ModelProvider, type ModelReply, type ModelRequest, type ToolCall, type Transport, type UsageExtract, type WireRequest, type WireResponse } from './types.js';

/**
 * OpenAI Responses API. Checked against the API reference (developers.openai.com/api/reference/resources/responses,
 * create method page text read 2026-12-20) and the prompt-caching guide: response id, object, created_at, status,
 * incomplete_details.reason, model, service_tier, output[] items {type "function_call": id, call_id, name, arguments,
 * status} and {type "message": content[] {type "output_text", text}}, usage.{input_tokens,
 * input_tokens_details.{cached_tokens, cache_write_tokens, cache_write_tokens_details.{ttl_30m_tokens, ttl_12h_tokens}},
 * output_tokens, output_tokens_details.reasoning_tokens, total_tokens}; ordinary input = input_tokens - cached_tokens -
 * cache_write_tokens; request fields instructions, input, tools[{type "function", name, description, parameters,
 * strict}], max_output_tokens, include ["reasoning.encrypted_content"], prompt_cache_options.ttl ("30m" default).
 * Assumed, not read: input items {type "function_call_output", call_id, output} (seen only in a summarised page) and
 * that replaying earlier output items verbatim is the right stateless continuation with store=false.
 */

export const RESPONSES_USAGE_WHITELIST = [
  'input_tokens', 'input_tokens_details.cached_tokens', 'input_tokens_details.cache_write_tokens',
  'input_tokens_details.cache_write_tokens_details.ttl_30m_tokens', 'input_tokens_details.cache_write_tokens_details.ttl_12h_tokens',
  'output_tokens', 'output_tokens_details.reasoning_tokens', 'total_tokens'
] as const;

export interface ResponsesOptions {
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
  /** prompt_cache_options.ttl sent with each request (never used to split reported writes). */
  cacheTtl?: '30m' | '12h';
  transport?: Transport;
}

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

function encodeInput(request: ModelRequest): unknown[] {
  const input: unknown[] = [];
  for (const item of request.transcript) {
    if (item.role === 'user') input.push({ role: 'user', content: item.content });
    else if (item.role === 'tool') input.push({ type: 'function_call_output', call_id: item.callId, output: item.content });
    else {
      const output = (item.providerState as { output?: unknown[] } | undefined)?.output;
      if (Array.isArray(output)) { input.push(...output); continue; }
      if (item.text) input.push({ role: 'assistant', content: item.text });
      for (const call of item.toolCalls) input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.argumentsText });
    }
  }
  return input;
}

function finishOf(body: any, toolCalls: ToolCall[]): { finish: FinishReason; detail: string | null } {
  const status = stringAt(body, 'status'), reason = stringAt(body, 'incomplete_details.reason');
  if (toolCalls.length) return { finish: 'tool_calls', detail: status };
  if (status === 'incomplete') return { finish: reason === 'max_output_tokens' ? 'length' : reason === 'content_filter' ? 'content_filter' : 'incomplete', detail: reason ?? status };
  return { finish: status === 'completed' ? 'stop' : 'incomplete', detail: status ?? 'no status' };
}

export function decodeResponsesBody(response: WireResponse): { reply: ModelReply; usageRaw: unknown } {
  let body: any;
  try { body = JSON.parse(response.bodyText); } catch { body = undefined; }
  const created = numberAt(body, 'created_at');
  const meta = { response_id: stringAt(body, 'id'), model_reported: stringAt(body, 'model'), system_fingerprint: null, service_tier: stringAt(body, 'service_tier'), created_at: created !== undefined ? new Date(created * 1000).toISOString() : null };
  if (response.status !== 200) {
    const error = new ProviderError('http', `HTTP ${response.status}`, response.status, RETRYABLE_STATUS.has(response.status));
    if (body && typeof body === 'object') { error.usageRaw = body.usage; error.meta = meta; }
    throw error;
  }
  if (body === undefined) throw new ProviderError('stream_cut', 'HTTP 200 body is not complete JSON', 200);
  if (stringAt(body, 'status') === 'failed') {
    const error = new ProviderError('http', `response failed: ${stringAt(body, 'error.code') ?? 'unknown'}`, 200, true);
    error.usageRaw = body.usage; error.meta = meta;
    throw error;
  }
  const output: any[] = Array.isArray(body.output) ? body.output : [];
  // Protocol turns.incomplete_reply: only a response with status "completed" whose call items are each completed (or
  // carry no item status) may run its calls; never default a missing status to completed.
  const items = output.filter(item => item?.type === 'function_call');
  const runnable = stringAt(body, 'status') === 'completed' && items.every(item => item.status === undefined || item.status === 'completed');
  // Review r7 §5 row 2: a call without a usable call_id (or duplicated, or with cut arguments) dispatches nothing.
  const problem = runnable ? toolCallProblem(items.map(item => ({ id: item.call_id, type: item.type, name: item.name, args: item.arguments })), 'function_call') : null;
  if (problem) { const error = new ProviderError('decode', problem, 200, false); error.usageRaw = body.usage; error.meta = meta; throw error; }
  const toolCalls: ToolCall[] = runnable ? items.map(item => ({ id: item.call_id as string, name: item.name as string, argumentsText: item.arguments as string })) : [];
  const text = output.filter(item => item?.type === 'message').flatMap(item => (item.content ?? []).filter((part: any) => part?.type === 'output_text').map((part: any) => String(part.text ?? ''))).join('');
  const { finish, detail } = finishOf(body, toolCalls);
  return { reply: { text, toolCalls, finish, providerState: { output }, meta: { ...meta, finish_detail: detail, dropped_tool_calls: items.length - toolCalls.length, response_ids: response.headers ?? {} } }, usageRaw: body.usage };
}

/**
 * Conservation rules (review r5 §4.2) over whitelisted Responses usage fields: cached + writes <= input, the two write
 * lifetimes add up to the writes, input + output = total, reasoning <= output. A missing write count or lifetime split
 * is reported as such (writes), never filled in from the request or assumed 0.
 */
export function responsesUsageFrom(fields: Record<string, number>, bad: string[]): UsageExtract {
  const notes: string[] = [];
  let writesState: UsageExtract['writes'] = 'reported';
  const result = (validity: UsageExtract['validity'], tokens: UsageExtract['tokens'] = null): UsageExtract => ({ fields, bad, tokens, reasoning_tokens: fields['output_tokens_details.reasoning_tokens'] ?? null, validity, writes: writesState, notes });
  if (bad.length) { notes.push(`not non-negative whole numbers: ${bad.join(', ')}`); return result('invalid'); }
  const input = fields.input_tokens, out = fields.output_tokens, cached = fields['input_tokens_details.cached_tokens'], total = fields.total_tokens, reasoning = fields['output_tokens_details.reasoning_tokens'];
  const reported = fields['input_tokens_details.cache_write_tokens'];
  const w30 = fields['input_tokens_details.cache_write_tokens_details.ttl_30m_tokens'], w12 = fields['input_tokens_details.cache_write_tokens_details.ttl_12h_tokens'];
  if (input === undefined || out === undefined || cached === undefined) { if (Object.keys(fields).length) notes.push('usage lacks input_tokens, output_tokens or cached_tokens: not priceable'); return result('incomplete'); }
  const writes = reported ?? 0;
  const broken: string[] = [];
  // Review r6 §2.2 (write-zero-one-ttl): a reported lifetime may never exceed the reported writes, a non-zero lifetime
  // contradicts zero writes, and positive writes with an incomplete split are parked, never half-used.
  for (const [name, part] of [['ttl_30m_tokens', w30], ['ttl_12h_tokens', w12]] as const) {
    if (part === undefined) continue;
    if (reported === undefined) { if (part > 0) broken.push(`${name} ${part} reported without cache_write_tokens`); }
    else if (part > reported) broken.push(`${name} ${part} > cache_write_tokens ${reported}`);
  }
  if (reported === undefined) { writesState = 'count_missing'; notes.push('cache_write_tokens absent: the written share of the input is unknown'); }
  else if (w30 !== undefined && w12 !== undefined) { if (w30 + w12 !== reported) broken.push(`ttl_30m_tokens ${w30} + ttl_12h_tokens ${w12} != cache_write_tokens ${reported}`); }
  else if (reported > 0) { writesState = 'ttl_split_missing'; notes.push('cache write lifetimes incomplete: not taken from the request'); }
  if (cached + writes > input) broken.push(`cached_tokens ${cached} + cache_write_tokens ${writes} > input_tokens ${input}`);
  if (total !== undefined && total !== input + out) broken.push(`total_tokens ${total} != input_tokens ${input} + output_tokens ${out}`);
  if (reasoning !== undefined && reasoning > out) broken.push(`reasoning_tokens ${reasoning} > output_tokens ${out}`);
  notes.push(...broken);
  if (broken.length) return result('invalid');
  const split = writesState === 'reported' ? { input_cache_write_30m: w30 ?? 0, input_cache_write_12h: w12 ?? 0 } : { input_cache_write_30m: 0, input_cache_write_12h: 0 };
  const tokens = { input_plain: input - cached - writes, input_cache_hit: cached, ...split, output: out, input_total: input };
  if (writesState === 'reported' && tokens.input_plain + tokens.input_cache_hit + tokens.input_cache_write_30m + tokens.input_cache_write_12h !== input) { notes.push('input components do not add up to input_tokens'); return result('invalid'); }
  return result('complete', tokens);
}

export function extractResponsesUsage(usageRaw: unknown): UsageExtract {
  const { fields, bad } = pickStrict(usageRaw, RESPONSES_USAGE_WHITELIST);
  return responsesUsageFrom(fields, bad);
}

export class OpenAIResponsesProvider implements ModelProvider {
  readonly kind = 'openai-responses' as const;
  readonly synthetic = false;
  readonly model: string;
  readonly send: Transport;
  private readonly url: string;

  /** Review r7 §5 row 2: no default endpoint or key variable; without both (and no injected transport) nothing is sent. */
  constructor(private readonly options: ResponsesOptions) {
    this.model = options.model;
    this.url = options.baseUrl ? `${options.baseUrl.replace(/\/$/, '')}/responses` : 'unset:no-endpoint';
    this.send = options.transport ?? (options.baseUrl && options.apiKeyEnv ? httpTransport(options.apiKeyEnv, options.timeoutMs ?? 180_000) : noEndpoint('openai-responses'));
  }

  encode(request: ModelRequest): WireRequest {
    const body = {
      model: this.model, instructions: request.system, input: encodeInput(request), store: false, include: ['reasoning.encrypted_content'],
      tools: request.tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false })),
      tool_choice: 'auto',
      ...(request.sampling.temperature !== undefined ? { temperature: request.sampling.temperature } : {}),
      ...(request.sampling.maxOutputTokens !== undefined ? { max_output_tokens: request.sampling.maxOutputTokens } : {}),
      ...(this.options.cacheTtl ? { prompt_cache_options: { ttl: this.options.cacheTtl } } : {})
    };
    return { url: this.url, body: JSON.stringify(body) };
  }

  decode(response: WireResponse) { return decodeResponsesBody(response); }
  extractUsage(usageRaw: unknown) { return extractResponsesUsage(usageRaw); }
}
