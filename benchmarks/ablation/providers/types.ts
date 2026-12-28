import type { TokenBreakdown } from '../prices.js';
import type { ToolSchema } from '../tools.js';

/**
 * Provider contract. A provider turns the neutral transcript into a wire request (encode), sends it (transport, which
 * tests replace) and turns the HTTP body back into a reply (decode). Usage is extracted through a per-provider
 * whitelist; nothing else from the response body reaches the ledger.
 */

export interface ToolCall { id: string; name: string; argumentsText: string }

export type TranscriptItem =
  | { role: 'user'; content: string }
  /** providerState holds what the provider must be sent back (reasoning_content, reasoning items); memory only. */
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; providerState?: unknown }
  | { role: 'tool'; callId: string; name: string; content: string };

export interface Sampling { temperature?: number; maxOutputTokens?: number }

export interface ModelRequest {
  system: string;
  transcript: TranscriptItem[];
  tools: ToolSchema[];
  sampling: Sampling;
}

/**
 * The credential is added by the transport at send time and never appears here. request_id: the meter's local id of
 * this transmission, handed to the transport so a spend reservation names the request it was taken for (review r8 §4.1).
 */
export interface WireRequest { url: string; body: string; request_id?: string }
/** headers: only the id headers of ID_HEADERS (names lower case), values cut at 200 characters (review r7 §5 row 2). */
export interface WireResponse { status: number; bodyText: string; headers?: Record<string, string> }

/** Response headers that carry request ids of the provider or a gateway; nothing else of the headers is kept. */
export const ID_HEADERS = ['x-request-id', 'request-id', 'x-ds-request-id', 'openai-request-id', 'x-gateway-request-id', 'x-gateway-response-id', 'x-upstream-request-id'] as const;

export function idHeaders(headers: { get(name: string): string | null }, names: readonly string[] = ID_HEADERS): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) { const value = headers.get(name); if (value !== null && value !== '') out[name] = value.slice(0, 200); }
  return out;
}

/**
 * Review r7 §5 row 2: a tool call is taken only with a non-empty string id that no other call of the reply has, the
 * function type, a name and arguments that are complete JSON (or empty). Anything else makes the whole reply a decode
 * failure that is not retried and dispatches nothing (a missing id never becomes the string "undefined").
 * Review r8 §4.1: an id of white space only is no id (the reply is refused; the id itself is never trimmed or
 * rewritten), and arguments must be a JSON object.
 */
export function toolCallProblem(calls: ReadonlyArray<{ id: unknown; type: unknown; name: unknown; args: unknown }>, type: string): string | null {
  const ids = new Set<string>();
  for (const [i, c] of calls.entries()) {
    if (typeof c.id !== 'string' || !c.id.trim()) return `tool call ${i}: no id`;
    if (ids.has(c.id)) return `tool call ${i}: duplicated id`;
    ids.add(c.id);
    if (c.type !== type) return `tool call ${i}: type is not ${type}`;
    if (typeof c.name !== 'string' || !c.name) return `tool call ${i}: no function name`;
    if (typeof c.args !== 'string') return `tool call ${i}: arguments are not a string`;
    if (c.args.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(c.args); } catch { return `tool call ${i}: arguments are not complete JSON`; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return `tool call ${i}: arguments are not a JSON object`;
    }
  }
  return null;
}

/**
 * Review r8 §4.1 (结束原因与工具列表一致): a Chat Completions reply that finished with "tool_calls" carries at least one
 * call, and a reply that carries calls finished with "tool_calls" (or stopped early: length, filter, no reason, whose
 * calls are dropped, protocol turns.incomplete_reply). A "stop" with calls or "tool_calls" without any is refused whole.
 */
export function finishProblem(finishRaw: string | null, calls: number): string | null {
  if (finishRaw === 'tool_calls' && calls === 0) return 'finish_reason tool_calls without any tool call';
  if (finishRaw === 'stop' && calls > 0) return `finish_reason stop with ${calls} tool call(s)`;
  return null;
}

export type FinishReason = 'tool_calls' | 'stop' | 'length' | 'content_filter' | 'incomplete' | 'other';

export interface ReplyMeta {
  response_id: string | null;
  model_reported: string | null;
  system_fingerprint: string | null;
  service_tier: string | null;
  /** Provider timestamp of the response (ISO), used to select time-of-day prices. */
  created_at: string | null;
  finish_detail: string | null;
  /** Tool calls the reply carried but that may not run (incomplete reply). */
  dropped_tool_calls?: number;
  /** Review r7 §2.3, §5 row 2: the id headers of the reply, and the settlement id of a route that bills per request. */
  response_ids?: Record<string, string>;
  billing_event_id?: string | null;
}

export interface ModelReply {
  text: string;
  toolCalls: ToolCall[];
  finish: FinishReason;
  providerState?: unknown;
  meta: ReplyMeta;
}

/**
 * Whitelisted usage: the raw fields kept (dotted names), whitelisted paths present with a value that is not a
 * non-negative whole number (bad), and the breakdown used for pricing. validity: complete (every field pricing needs is
 * present and the fields agree: hit + miss = input, input + output = total, reasoning <= output, aliases equal),
 * invalid (they contradict each other; never priced), incomplete (a needed field is missing; never filled in).
 * writes: whether the cache-write count and its lifetime split were reported (pricing refuses to assume 0 for a model
 * that has write rates).
 */
export interface UsageExtract {
  fields: Record<string, number>;
  bad: string[];
  tokens: TokenBreakdown | null;
  reasoning_tokens: number | null;
  validity: 'complete' | 'invalid' | 'incomplete';
  writes: 'reported' | 'count_missing' | 'ttl_split_missing' | 'not_applicable';
  /** Arithmetic or consistency notes, e.g. a derived split or a mismatch between redundant fields. */
  notes: string[];
}

export type ProviderErrorKind = 'http' | 'network' | 'stream_cut' | 'decode' | 'timeout';

export class ProviderError extends Error {
  /** A failed response may still report usage (billed); the meter keeps it. */
  usageRaw?: unknown;
  meta?: Partial<ReplyMeta>;

  constructor(readonly kind: ProviderErrorKind, message: string, readonly status: number | null = null, readonly retryable = true) {
    super(message);
  }
}

export type Transport = (wire: WireRequest, signal: AbortSignal) => Promise<WireResponse>;

export interface ModelProvider {
  readonly kind: 'openai-chat' | 'openai-responses' | 'scripted' | 'gateway';
  readonly model: string;
  /** true when usage numbers are not from a real provider (scripted runs are labelled as such everywhere). */
  readonly synthetic: boolean;
  encode(request: ModelRequest): WireRequest;
  send: Transport;
  /** Parses a response body; also returns the raw usage object (or undefined) for the meter's whitelist. */
  decode(response: WireResponse): { reply: ModelReply; usageRaw: unknown };
  extractUsage(usageRaw: unknown): UsageExtract;
}

/** Reads a dotted path from an unknown object; only finite numbers are returned. */
export function numberAt(obj: unknown, path: string): number | undefined {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'number' && Number.isFinite(cur) ? cur : undefined;
}

export function stringAt(obj: unknown, path: string): string | null {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return null;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'string' ? cur : null;
}

/** Keeps only the whitelisted numeric fields that are present. */
export function pick(obj: unknown, whitelist: readonly string[]): Record<string, number> {
  return pickStrict(obj, whitelist).fields;
}

/** Whitelisted fields that are non-negative safe integers, and the whitelisted paths present with any other value. */
export function pickStrict(obj: unknown, whitelist: readonly string[]): { fields: Record<string, number>; bad: string[] } {
  const fields: Record<string, number> = {}, bad: string[] = [];
  for (const path of whitelist) {
    let cur: unknown = obj;
    for (const part of path.split('.')) cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined;
    if (cur === undefined || cur === null) continue;
    if (typeof cur === 'number' && Number.isSafeInteger(cur) && cur >= 0) fields[path] = cur; else bad.push(path);
  }
  return { fields, bad };
}

/** Rebuilds the nested object of dotted whitelisted fields (as stored in a ledger row). */
export function unflatten(fields: Record<string, number>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(fields)) {
    const parts = path.split('.');
    let cur = out;
    for (const part of parts.slice(0, -1)) cur = (cur[part] ??= {}) as Record<string, unknown>;
    cur[parts.at(-1)!] = value;
  }
  return out;
}

/**
 * fetch-based transport; the API key is read from the named environment variable at send time. Review r7 §5 row 2:
 * there is no default endpoint or key variable anywhere (both are named explicitly by the run config), redirects are
 * not followed, and the id headers of the reply are kept.
 */
export function httpTransport(apiKeyEnv: string, timeoutMs: number): Transport {
  return async (wire, signal) => {
    const key = process.env[apiKeyEnv];
    if (!key) throw new ProviderError('network', `${apiKeyEnv} is not set`, null, false);
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetch(wire.url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: wire.body, signal: AbortSignal.any([signal, timeout]) });
    } catch (err) {
      throw new ProviderError(timeout.aborted ? 'timeout' : 'network', `request failed before a response: ${(err as Error).name}`);
    }
    const headers = idHeaders(response.headers);
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel().catch(() => undefined); throw new ProviderError('http', `HTTP ${response.status}: redirects are not followed`, response.status, false); }
    try {
      return { status: response.status, bodyText: await response.text(), headers };
    } catch (err) {
      throw new ProviderError('stream_cut', `response body ended early: ${(err as Error).name}`, response.status);
    }
  };
}

/** The transport of a provider whose run config named no endpoint: it sends nothing, anywhere. */
export const noEndpoint = (kind: string): Transport => async () => { throw new ProviderError('network', `${kind}: no endpoint and key variable were named (there is no default endpoint); nothing was sent`, null, false); };
