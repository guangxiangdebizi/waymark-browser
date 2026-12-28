import { canonicalSha256, sha256 } from '../canonical.js';
import { finishProblem, toolCallProblem, type FinishReason, type ModelReply, type ToolCall } from '../providers/types.js';

/**
 * Gateway response normalisation (review r6 §8 G1-G2). Question: what did the gateway actually return, field by field,
 * and what of it may be priced? Invariants:
 * - Nothing is assumed to pass through: each official usage path is looked up at the gateway paths the mapping version
 *   lists, and every lookup leaves one audit row (official path | gateway path | type/unit | value | passthrough /
 *   renamed / derived / missing / contradictory | mapping version | priceable). Unrecognised usage keys are recorded by
 *   name and type only.
 * - A value is priced only as the official schema defines it (the conservation rules of providers/openaiChat.ts run on
 *   the normalised fields); two gateway paths that disagree make the field invalid; cached_tokens alone is not split
 *   into hit/miss until the route's semantics are proven (mapping derive_miss_from_cached).
 * - Tool calls are checked strictly (id, type, name, arguments, unique ids, finish reason); a reply that breaks a rule
 *   dispatches nothing. Messages never contain body text, so the ledger and logs cannot carry it.
 */

export interface UsageFieldSpec { official: string; candidates: string[]; type: 'integer'; unit: 'tokens'; priceable: boolean; check_only?: boolean }
export interface UsageMapping { version: string; fields: UsageFieldSpec[]; derive_miss_from_cached: boolean; id_paths: { upstream_response: string } }

/** Version 1: the official DeepSeek paths only (what the gateway returns is established at the smoke run; a v2 adds renames). */
export const GATEWAY_MAPPING_V1: UsageMapping = Object.freeze({
  version: 'gateway-usage-map/1',
  fields: [
    { official: 'prompt_tokens', candidates: ['usage.prompt_tokens'], type: 'integer', unit: 'tokens', priceable: true },
    { official: 'prompt_cache_hit_tokens', candidates: ['usage.prompt_cache_hit_tokens'], type: 'integer', unit: 'tokens', priceable: true },
    { official: 'prompt_cache_miss_tokens', candidates: ['usage.prompt_cache_miss_tokens'], type: 'integer', unit: 'tokens', priceable: true },
    { official: 'prompt_tokens_details.cached_tokens', candidates: ['usage.prompt_tokens_details.cached_tokens'], type: 'integer', unit: 'tokens', priceable: false },
    { official: 'completion_tokens', candidates: ['usage.completion_tokens'], type: 'integer', unit: 'tokens', priceable: true },
    { official: 'completion_tokens_details.reasoning_tokens', candidates: ['usage.completion_tokens_details.reasoning_tokens'], type: 'integer', unit: 'tokens', priceable: false },
    { official: 'total_tokens', candidates: ['usage.total_tokens'], type: 'integer', unit: 'tokens', priceable: false, check_only: true }
  ],
  derive_miss_from_cached: false,
  id_paths: { upstream_response: 'id' }
}) as UsageMapping;
export const mappingSha = (m: UsageMapping) => canonicalSha256(m);

export type Provenance = 'passthrough' | 'renamed' | 'derived' | 'missing' | 'contradictory' | 'unrecognised';
export interface FieldAudit {
  official_path: string | null; gateway_path: string | null; type: string; unit: string | null;
  value_or_null: number | null; provenance: Provenance; validity: 'valid' | 'invalid' | 'absent';
  derivation: string | null; mapping_version: string; priceable: boolean;
}

export interface GatewayReply {
  status: number; bodyText: string;
  ids: { gateway_request: string | null; gateway_response: string | null; upstream_request: string | null; upstream_response: string | null };
  received_at: string; body_sha256: string;
}

const at = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((cur, part) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined), obj);
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v);

function leafPaths(obj: unknown, prefix: string): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) => leafPaths(v, `${prefix}.${k}`));
}

/** Official-shaped usage (values as the gateway gave them, invalid ones included so the meter marks them bad) and the audit. */
export function normalizeUsage(body: unknown, mapping: UsageMapping): { usage: Record<string, unknown> | undefined; fields: FieldAudit[] } {
  const fields: FieldAudit[] = [], flat: Record<string, unknown> = {};
  const row = (r: Omit<FieldAudit, 'mapping_version' | 'unit' | 'type'> & { type?: string; unit?: string | null }): void => { fields.push({ type: 'integer', unit: 'tokens', ...r, mapping_version: mapping.version }); };
  for (const spec of mapping.fields) {
    const found = spec.candidates.map(path => ({ path, value: at(body, path) })).filter(f => f.value !== undefined && f.value !== null);
    if (!found.length) { row({ official_path: spec.official, gateway_path: null, value_or_null: null, provenance: 'missing', validity: 'absent', derivation: null, priceable: false }); continue; }
    if (new Set(found.map(f => JSON.stringify(f.value))).size > 1) {
      for (const f of found) row({ official_path: spec.official, gateway_path: f.path, type: typeOf(f.value), value_or_null: whole(f.value) ? f.value : null, provenance: 'contradictory', validity: 'invalid', derivation: null, priceable: false });
      flat[spec.official] = 'contradictory';
      continue;
    }
    const f = found[0], valid = whole(f.value);
    row({ official_path: spec.official, gateway_path: f.path, type: typeOf(f.value), value_or_null: valid ? f.value as number : null, provenance: f.path === `usage.${spec.official}` ? 'passthrough' : 'renamed', validity: valid ? 'valid' : 'invalid', derivation: null, priceable: valid && spec.priceable });
    flat[spec.official] = f.value;
  }
  const hasSplit = 'prompt_cache_hit_tokens' in flat || 'prompt_cache_miss_tokens' in flat;
  if (!hasSplit && whole(flat['prompt_tokens_details.cached_tokens']) && whole(flat.prompt_tokens)) {
    if (mapping.derive_miss_from_cached && (flat.prompt_tokens as number) >= (flat['prompt_tokens_details.cached_tokens'] as number)) {
      flat.prompt_cache_hit_tokens = flat['prompt_tokens_details.cached_tokens'];
      flat.prompt_cache_miss_tokens = (flat.prompt_tokens as number) - (flat['prompt_tokens_details.cached_tokens'] as number);
      for (const k of ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens']) row({ official_path: k, gateway_path: null, value_or_null: flat[k] as number, provenance: 'derived', validity: 'valid', derivation: k.endsWith('hit_tokens') ? 'cached_tokens (route semantics proven in this mapping)' : 'prompt_tokens - cached_tokens', priceable: true });
    } else {
      // Not proven: keep the alias out of the priced fields (pricing sees no split: usage_incomplete).
      delete flat['prompt_tokens_details.cached_tokens'];
      fields.find(x => x.official_path === 'prompt_tokens_details.cached_tokens')!.derivation = 'cached_tokens alone: the hit/miss split is not derived until the route semantics are proven';
    }
  }
  const usage = at(body, 'usage');
  if (usage && typeof usage === 'object') {
    const known = new Set(mapping.fields.flatMap(s => s.candidates));
    for (const path of leafPaths(usage, 'usage')) if (!known.has(path)) row({ official_path: null, gateway_path: path, type: typeOf(at(body, path)), unit: null, value_or_null: null, provenance: 'unrecognised', validity: 'absent', derivation: null, priceable: false });
  }
  if (!usage || typeof usage !== 'object') return { usage: undefined, fields };
  const nested: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(flat)) {
    const parts = path.split('.');
    let cur = nested;
    for (const part of parts.slice(0, -1)) cur = (cur[part] ??= {}) as Record<string, unknown>;
    cur[parts.at(-1)!] = value;
  }
  return { usage: nested, fields };
}

export type GatewayErrorKind = 'http' | 'stream_cut' | 'decode';
export interface Normalized {
  reply: ModelReply | null;
  usage: Record<string, unknown> | undefined;
  fields: FieldAudit[];
  error: { kind: GatewayErrorKind; message: string; retryable: boolean } | null;
  model_reported: string | null;
  model_drift: boolean;
}

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);
const FINISH: Record<string, FinishReason> = { tool_calls: 'tool_calls', stop: 'stop', length: 'length', content_filter: 'content_filter' };

/** Strict decode of one gateway reply; never puts body text into a message. */
export function normalizeGateway(r: GatewayReply, mapping: UsageMapping, allowedModels: string[]): Normalized {
  let body: any;
  try { body = JSON.parse(r.bodyText); } catch { body = undefined; }
  if (sha256(r.bodyText) !== r.body_sha256) throw new Error('reply digest does not match its body');
  const { usage, fields } = body === undefined ? { usage: undefined, fields: [] as FieldAudit[] } : normalizeUsage(body, mapping);
  const model = typeof body?.model === 'string' ? body.model : null;
  const base = { usage, fields, model_reported: model, model_drift: model !== null && !allowedModels.includes(model) };
  const fail = (kind: GatewayErrorKind, message: string, retryable: boolean): Normalized => ({ ...base, reply: null, error: { kind, message, retryable } });
  if (r.status !== 200) return fail('http', `HTTP ${r.status}`, RETRYABLE.has(r.status));
  if (body === undefined) return fail('stream_cut', 'HTTP 200 body is not complete JSON', true);
  const choice = body?.choices?.[0];
  if (!choice?.message || typeof choice.message !== 'object') return fail('decode', 'response has no choices[0].message', true);
  const finishRaw = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
  const raw: any[] = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : choice.message.tool_calls == null ? [] : [null];
  // One rule for every provider (providers/types.toolCallProblem, review r7 §5 row 2).
  const problem = toolCallProblem(raw.map(call => ({ id: call?.id, type: call?.type, name: call?.function?.name, args: call?.function?.arguments })), 'function') ?? finishProblem(finishRaw, raw.length);
  if (problem) return fail('decode', problem, false);
  const runnable = finishRaw === 'tool_calls' || finishRaw === 'stop';
  const toolCalls: ToolCall[] = runnable ? raw.map(call => ({ id: call.id, name: call.function.name, argumentsText: call.function.arguments })) : [];
  const created = typeof body.created === 'number' ? new Date(body.created * 1000).toISOString() : null;
  const reasoning = typeof choice.message.reasoning_content === 'string' ? choice.message.reasoning_content : null;
  return {
    ...base, error: null,
    reply: {
      text: typeof choice.message.content === 'string' ? choice.message.content : '', toolCalls,
      finish: (finishRaw ? FINISH[finishRaw] : undefined) ?? 'other',
      ...(reasoning !== null ? { providerState: { reasoning_content: reasoning } } : {}),
      meta: { response_id: typeof body.id === 'string' ? body.id : null, model_reported: model, system_fingerprint: typeof body.system_fingerprint === 'string' ? body.system_fingerprint : null, service_tier: typeof body.service_tier === 'string' ? body.service_tier : null, created_at: created, finish_detail: finishRaw, dropped_tool_calls: raw.length - toolCalls.length }
    }
  };
}
