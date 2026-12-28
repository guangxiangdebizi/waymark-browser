import { nanoPerToken } from '../prices.js';
import type { GatewayConfig } from './config.js';

/**
 * Review r8 §4.1 (不是费用硬上限): the worst-case quote of one gateway request, from the request itself, before it is
 * sent. Question: what is the most this request can cost? Invariants:
 * - Input tokens <= UTF-8 bytes of the body (byte-level tokenizer: a token covers at least one byte; the body holds the
 *   system prompt, the transcript, the tool schemas and JSON punctuation) + the route's template overhead per request and
 *   per message or tool (request_bound, stated by the authorised route).
 * - Output tokens <= max_tokens of the body, which must be present and at most request_bound.max_output_tokens; with
 *   thinking enabled, <= the route's billable_output_tokens (reasoning is billed as output and can exceed max_tokens).
 * - Every input token at the worst input rate (no cache discount assumed), every output token at the worst output rate.
 * - A request whose quote cannot be computed, or exceeds the reservation, is not sent. After the reply, usage above a
 *   bound is a violation: the assumptions did not hold, so the route halts instead of trusting the next quote.
 */

export interface Quote { input_bound: number; output_bound: number; quote_nano: bigint; basis: string }

export class QuoteError extends Error {}

export function quoteRequest(config: GatewayConfig, body: string): Quote {
  const b = config.request_bound;
  let parsed: { messages?: unknown; tools?: unknown; max_tokens?: unknown };
  try { parsed = JSON.parse(body); } catch { throw new QuoteError('the request body is not JSON: no quote, nothing is sent'); }
  if (!Array.isArray(parsed.messages)) throw new QuoteError('the request has no messages: no quote, nothing is sent');
  const maxTokens = parsed.max_tokens;
  if (!(Number.isSafeInteger(maxTokens) && (maxTokens as number) >= 1)) throw new QuoteError('the request carries no max_tokens: its output is not bounded, nothing is sent');
  if ((maxTokens as number) > b.max_output_tokens) throw new QuoteError(`max_tokens ${maxTokens} exceeds the route's max_output_tokens ${b.max_output_tokens}`);
  let output = maxTokens as number;
  if (config.thinking === 'enabled') {
    if (b.billable_output_tokens === null) throw new QuoteError('thinking is enabled and the route states no billable_output_tokens: the billed output is not bounded, nothing is sent');
    output = b.billable_output_tokens;
  }
  const items = parsed.messages.length + (Array.isArray(parsed.tools) ? parsed.tools.length : 0);
  const input = Buffer.byteLength(body, 'utf8') + b.overhead_tokens_base + b.overhead_tokens_per_item * items;
  const quote = BigInt(input) * nanoPerToken(b.worst_rates.input) + BigInt(output) * nanoPerToken(b.worst_rates.output);
  return { input_bound: input, output_bound: output, quote_nano: quote, basis: `bytes+${b.overhead_tokens_base}+${b.overhead_tokens_per_item}x${items} at ${b.worst_rates.input}/${b.worst_rates.output} USD per 1M` };
}

/** Usage against the quote's bounds and the reservation; the violations found (none: []). */
export function boundViolations(quote: Quote, tokens: { hit: number; miss: number; out: number }, settledNano: bigint, reservedNano: bigint): string[] {
  const out: string[] = [];
  if (tokens.hit + tokens.miss > quote.input_bound) out.push(`input ${tokens.hit + tokens.miss} tokens > bound ${quote.input_bound}`);
  if (tokens.out > quote.output_bound) out.push(`output ${tokens.out} tokens > bound ${quote.output_bound}`);
  if (settledNano > reservedNano) out.push(`fixed-reference cost ${settledNano} > reservation ${reservedNano} nano USD`);
  return out;
}
