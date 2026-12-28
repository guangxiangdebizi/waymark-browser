import { BILLING_BINDINGS } from './protocol.js';
import { CHAT_USAGE_WHITELIST, chatUsageFrom } from './providers/openaiChat.js';
import { RESPONSES_USAGE_WHITELIST, responsesUsageFrom } from './providers/openaiResponses.js';
import type { UsageExtract } from './providers/types.js';

/**
 * The one validation routine for usage as a ledger row stores it (review r6 §2.2, negative-row): the flattened
 * whitelisted fields are checked again whenever a row is read, never trusted because the writer checked them once.
 * Every key must be a whitelisted path of the provider's usage schema (protocol BILLING_BINDINGS), every value a
 * non-negative safe integer, usage_bad a list of distinct whitelisted paths; then the schema's own conservation rules
 * apply (providers/openaiChat.ts, providers/openaiResponses.ts) and the priced components must add up to the input.
 */

const SCHEMAS: Record<string, { whitelist: readonly string[]; derive: (fields: Record<string, number>, bad: string[]) => UsageExtract }> = {
  'deepseek-chat/usage-v1': { whitelist: CHAT_USAGE_WHITELIST, derive: chatUsageFrom },
  'openai-responses/usage-v1': { whitelist: RESPONSES_USAGE_WHITELIST, derive: responsesUsageFrom }
};

const invalid = (note: string): UsageExtract => ({ fields: {}, bad: [], tokens: null, reasoning_tokens: null, validity: 'invalid', writes: 'not_applicable', notes: [note] });
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function validateFlatUsage(provider: string, usage: unknown, bad: unknown = []): UsageExtract {
  const schema = SCHEMAS[(BILLING_BINDINGS as Record<string, { usage_schema: string }>)[provider]?.usage_schema ?? ''];
  if (!schema) return invalid(`row: no usage schema is bound to provider ${JSON.stringify(provider)}`);
  if (!isObject(usage)) return invalid('row: usage is not an object');
  const fields: Record<string, number> = {};
  for (const [path, value] of Object.entries(usage)) {
    if (!schema.whitelist.includes(path)) return invalid(`row: ${path} is not a whitelisted usage path`);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid(`row: ${path} is ${JSON.stringify(value)}, not a non-negative safe integer`);
    fields[path] = value;
  }
  if (!Array.isArray(bad) || bad.some(path => typeof path !== 'string' || !schema.whitelist.includes(path)) || new Set(bad).size !== bad.length) return invalid('row: usage_bad is not a list of distinct whitelisted paths');
  if (bad.some(path => path in fields)) return invalid('row: a path is both kept and listed as bad');
  const extract = schema.derive(fields, bad as string[]);
  const t = extract.tokens;
  if (t && (extract.writes === 'reported' || extract.writes === 'not_applicable')) {
    const parts = [t.input_plain, t.input_cache_hit, t.input_cache_write_30m, t.input_cache_write_12h, t.output, t.input_total];
    if (parts.some(n => !Number.isSafeInteger(n) || n < 0) || t.input_plain + t.input_cache_hit + t.input_cache_write_30m + t.input_cache_write_12h !== t.input_total) return { ...extract, tokens: null, validity: 'invalid', notes: [...extract.notes, 'priced components are not non-negative integers adding up to the input'] };
  }
  return extract;
}
