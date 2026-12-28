import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './canonical.js';
import { createOnce } from './claims.js';

/**
 * Versioned price tables. Rates are per 1M tokens in the model's currency (no conversion here). A rate is selected by
 * the model's dimensions: time window (DeepSeek peak/off-peak), service tier and context tier (OpenAI short/long).
 * Costs are integers in nano-currency (1e-9): a rate is read as a decimal (at most 3 decimals per 1M tokens) into a
 * whole number of nano-currency per token, and amounts are bigint, so no floating point touches money (review r6
 * §2.2). Anything that cannot be priced unambiguously is "price_unresolved" with a reason, never a guess.
 */

export const COMPONENTS = ['input_plain', 'input_cache_hit', 'input_cache_write_30m', 'input_cache_write_12h', 'output'] as const;
export type Component = typeof COMPONENTS[number];
export type Rates = Partial<Record<Component, number>>;

export interface TimeWindowSpec {
  timezone: 'UTC';
  default: string;
  windows: Array<{ name: string; days: number[]; ranges: Array<[string, string]>; except_calendar?: string }>;
  calendars?: Record<string, { years_covered: number[]; dates: string[] }>;
}

export interface ModelPrices {
  provider: string;
  currency: string;
  dimensions: Array<'time_window' | 'service_tier' | 'context_tier'>;
  time_window?: TimeWindowSpec;
  /** Response service_tier value → rate key part; values missing here are unresolved. */
  service_tiers?: Record<string, string>;
  context_tiers?: Array<{ name: string; max_input_tokens?: number }>;
  /** Model names the provider reports for this priced model, besides the requested id (empty: must be equal). */
  reported_models?: string[];
  rates: Record<string, Rates>;
  notes?: string[];
}

export interface PriceTable {
  schema: 'wm-ablation-prices/1';
  version: string;
  synthetic?: boolean;
  sources?: unknown;
  models: Record<string, ModelPrices>;
}

export interface TokenBreakdown { input_plain: number; input_cache_hit: number; input_cache_write_30m: number; input_cache_write_12h: number; output: number; input_total: number }
export interface PriceContext { priced_at: string; service_tier?: string | null }

export type Priced =
  | { status: 'priced'; currency: string; cost_nano: bigint; rate_key: string; price_table: string; components: Partial<Record<Component, bigint>> }
  | { status: 'price_unresolved'; reason: string; price_table: string };

/** Nano-currency per token for a per-1M rate (rate x 1e9 / 1e6), read from its decimal digits; more than 3 decimals is refused. */
export function nanoPerToken(ratePerMillion: number): bigint {
  const text = typeof ratePerMillion === 'number' && Number.isFinite(ratePerMillion) ? String(ratePerMillion) : '';
  const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(text);
  if (!m) throw new Error(`Rate ${ratePerMillion} per 1M tokens is not a non-negative decimal with at most 3 decimals`);
  return BigInt(m[1]) * 1000n + BigInt((m[2] ?? '').padEnd(3, '0'));
}

export function validatePriceTable(table: PriceTable): string[] {
  const problems: string[] = [];
  if (table.schema !== 'wm-ablation-prices/1') problems.push('schema must be wm-ablation-prices/1');
  if (!table.version) problems.push('version is required');
  for (const [model, prices] of Object.entries(table.models ?? {})) {
    if (!prices.currency) problems.push(`${model}: currency is required`);
    if (prices.dimensions.includes('time_window') && !prices.time_window) problems.push(`${model}: time_window spec missing`);
    if (prices.dimensions.includes('service_tier') && !prices.service_tiers) problems.push(`${model}: service_tiers map missing`);
    if (prices.dimensions.includes('context_tier') && !prices.context_tiers?.length) problems.push(`${model}: context_tiers missing`);
    for (const [key, rates] of Object.entries(prices.rates)) {
      for (const [component, rate] of Object.entries(rates)) {
        if (!COMPONENTS.includes(component as Component)) problems.push(`${model}/${key}: unknown component ${component}`);
        try { nanoPerToken(rate as number); } catch (err) { problems.push(`${model}/${key}/${component}: ${(err as Error).message}`); }
      }
    }
  }
  return problems;
}

/** A price table from its bytes (one read: the digest is of exactly the bytes parsed). */
export function parsePriceTable(bytes: Buffer, what: string): { table: PriceTable; sha256: string; bytes: Buffer } {
  const table = JSON.parse(bytes.toString('utf8')) as PriceTable;
  const problems = validatePriceTable(table);
  if (problems.length) throw new Error(`Price table ${what} is invalid: ${problems.join('; ')}`);
  return { table, sha256: sha256(bytes), bytes };
}

export function loadPriceTable(path: string): { table: PriceTable; sha256: string } {
  const { table, sha256: digest } = parsePriceTable(readFileSync(path), path);
  return { table, sha256: digest };
}

export const frozenPricesPath = (runDir: string) => join(runDir, 'frozen', 'prices.json');

/**
 * The run's price table is frozen as bytes on the first session (<run>/frozen/prices.json); later sessions must bring a
 * table with the same bytes, and verify-ledger and the summary reprice from the frozen copy only. Review r7 §2.3: the
 * session reads its table once and hands those bytes here; the frozen copy is created from them (never by reading the
 * source path again), and the table returned is the one parsed from the frozen bytes, which must equal them.
 */
export function freezePriceTable(runDir: string, source: { bytes: Buffer; sha256: string }, what = 'the session\'s price table'): { table: PriceTable; sha256: string } {
  const frozen = frozenPricesPath(runDir);
  if (!existsSync(frozen)) createOnce(frozen, source.bytes);
  const kept = parsePriceTable(readFileSync(frozen), frozen);
  if (kept.sha256 !== source.sha256) throw new Error(`This run's prices are frozen as ${kept.table.version} (sha256 ${kept.sha256.slice(0, 12)}); ${what} differs. Start a new run directory for other prices.`);
  return { table: kept.table, sha256: kept.sha256 };
}

const minutes = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

function timeWindow(spec: TimeWindowSpec, at: Date): { value?: string; reason?: string } {
  if (Number.isNaN(at.getTime())) return { reason: 'no valid pricing timestamp' };
  const day = at.getUTCDay(), minute = at.getUTCHours() * 60 + at.getUTCMinutes(), date = at.toISOString().slice(0, 10);
  for (const window of spec.windows) {
    if (!window.days.includes(day) || !window.ranges.some(([from, to]) => minute >= minutes(from) && minute < minutes(to))) continue;
    if (window.except_calendar) {
      const calendar = spec.calendars?.[window.except_calendar];
      if (!calendar?.years_covered.includes(at.getUTCFullYear())) return { reason: `calendar ${window.except_calendar} does not cover ${at.getUTCFullYear()}, so ${date} may be an exception to window ${window.name}` };
      if (calendar.dates.includes(date)) continue;
    }
    return { value: window.name };
  }
  return { value: spec.default };
}

/** The longest request window priced from its two ends (protocol billing.time); longer windows are unresolved. */
export const MAX_WINDOW_MS = 24 * 3_600_000;

/**
 * Every instant in [from, to] where the time-window rate can change: both ends, each UTC midnight and each range start
 * and end of every day the window touches (review r6 §2.2 wide-window: both ends off-peak, the middle peak).
 */
export function rateBoundaries(spec: TimeWindowSpec, from: Date, to: Date): Date[] {
  const out = [from, to];
  const day0 = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  for (let day = day0; day <= to.getTime(); day += 86_400_000) {
    const marks = [0, ...spec.windows.flatMap(w => w.ranges.flatMap(([a, b]) => [minutes(a), minutes(b)]))];
    for (const minute of marks) { const t = day + minute * 60_000; if (t > from.getTime() && t < to.getTime()) out.push(new Date(t)); }
  }
  return out;
}

/** The one rate key of a request window, or why there is none (a boundary inside it changes the rate, a calendar gap). */
export function windowRateKey(prices: ModelPrices, tokens: TokenBreakdown, ctx: { from: string; to: string; service_tier?: string | null }): { key?: string; reason?: string } {
  const from = new Date(ctx.from), to = new Date(ctx.to);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) return { reason: 'the request window is not a valid time interval' };
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS) return { reason: 'the request window is longer than 24 h' };
  const instants = prices.dimensions.includes('time_window') ? rateBoundaries(prices.time_window!, from, to) : [from];
  const keys = new Set<string>();
  for (const at of instants) {
    const got = rateKey(prices, tokens, { priced_at: at.toISOString(), service_tier: ctx.service_tier });
    if (!got.key) return { reason: got.reason };
    keys.add(got.key);
  }
  return keys.size === 1 ? { key: [...keys][0] } : { reason: `the request window spans rates ${[...keys].join(', ')}` };
}

function rateKey(prices: ModelPrices, tokens: TokenBreakdown, ctx: PriceContext): { key?: string; reason?: string } {
  const parts: string[] = [];
  for (const dimension of prices.dimensions) {
    if (dimension === 'time_window') {
      const got = timeWindow(prices.time_window!, new Date(ctx.priced_at));
      if (!got.value) return { reason: got.reason };
      parts.push(got.value);
    } else if (dimension === 'service_tier') {
      const tier = ctx.service_tier ? prices.service_tiers![ctx.service_tier] : undefined;
      if (!tier) return { reason: `service tier ${JSON.stringify(ctx.service_tier ?? null)} has no price` };
      parts.push(tier);
    } else {
      const tier = prices.context_tiers!.find(t => t.max_input_tokens === undefined || tokens.input_total <= t.max_input_tokens);
      if (!tier) return { reason: `no context tier for ${tokens.input_total} input tokens` };
      parts.push(tier.name);
    }
  }
  return { key: parts.join('/') || 'default' };
}

export function priceRequest(table: PriceTable, model: string, tokens: TokenBreakdown, ctx: PriceContext | { from: string; to: string; service_tier?: string | null }): Priced {
  const prices = table.models[model];
  if (!prices) return { status: 'price_unresolved', reason: `model ${model} is not in price table ${table.version}`, price_table: table.version };
  const { key, reason } = 'from' in ctx ? windowRateKey(prices, tokens, ctx) : rateKey(prices, tokens, ctx);
  if (!key) return { status: 'price_unresolved', reason: reason ?? 'no rate key', price_table: table.version };
  const rates = prices.rates[key];
  if (!rates) return { status: 'price_unresolved', reason: `no rates for ${model}/${key}`, price_table: table.version };
  const components: Partial<Record<Component, bigint>> = {};
  let total = 0n;
  for (const component of COMPONENTS) {
    const count = tokens[component];
    if (!count) continue;
    if (!Number.isSafeInteger(count) || count < 0) return { status: 'price_unresolved', reason: `${component} count ${count} is not a non-negative integer`, price_table: table.version };
    const rate = rates[component];
    if (rate === undefined) return { status: 'price_unresolved', reason: `${count} ${component} tokens but no ${component} rate for ${model}/${key}`, price_table: table.version };
    components[component] = BigInt(count) * nanoPerToken(rate);
    total += components[component]!;
  }
  return { status: 'priced', currency: prices.currency, cost_nano: total, rate_key: key, price_table: table.version, components };
}

/** Formats a nano-currency integer (bigint for totals) as a decimal string, e.g. 1234567n → "0.001234567". */
export function formatNano(nano: bigint | number): string {
  const value = BigInt(nano), negative = value < 0n, abs = negative ? -value : value;
  const whole = abs / 1_000_000_000n, frac = (abs % 1_000_000_000n).toString().padStart(9, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}
