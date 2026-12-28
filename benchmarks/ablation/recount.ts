import { BILLING_BINDINGS } from './protocol.js';

/**
 * Independent recount of every cost from the frozen rows (review r6 §2.2: the verifier must not share the summariser's
 * formula). This file imports nothing from costs.ts, prices.ts, usage.ts or the providers: it reads the flattened usage
 * fields itself, re-derives the priced components with its own arithmetic, finds the rate by sampling every minute of
 * the request window (costs.ts enumerates boundaries instead), multiplies with its own decimal parser, groups billing
 * events and allocates them on its own. Only the frozen protocol binding (provider kind -> price product) is shared,
 * because it is data, not a formula. verify-ledger requires both implementations to agree on every transmission, every
 * event and every cell total; any difference blocks a formal summary.
 */

type Obj = Record<string, unknown>;
export interface Recounted { status: string; cost: bigint | null; currency: string | null; rate_key: string | null }
export interface RecountEvent { state: string; cost: bigint | null; currency: string | null; cell: string | null }
export interface Recount { transmissions: Map<string, Recounted>; events: Map<string, RecountEvent>; cells: Map<string, Map<string, bigint>> }

const CHAT = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'prompt_tokens_details.cached_tokens', 'completion_tokens_details.reasoning_tokens'];
const RESP = ['input_tokens', 'input_tokens_details.cached_tokens', 'input_tokens_details.cache_write_tokens', 'input_tokens_details.cache_write_tokens_details.ttl_30m_tokens', 'input_tokens_details.cache_write_tokens_details.ttl_12h_tokens', 'output_tokens', 'output_tokens_details.reasoning_tokens', 'total_tokens'];
const SKEW = 300_000, MAX_WINDOW = 86_400_000;

const obj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Nano-currency per token from a per-1M rate written with at most three decimals: the digits shifted by three places. */
function nano(rate: unknown): bigint | null {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return null;
  const [int, frac = ''] = String(rate).split('.');
  if (!/^\d+$/.test(int) || !/^\d{0,3}$/.test(frac)) return null;
  return BigInt(int + frac + '000'.slice(frac.length));
}

type Parts = { plain: number; hit: number; w30: number; w12: number; out: number; input: number; writesKnown: boolean | 'na' };

function parts(schema: 'chat' | 'responses', usage: unknown, bad: unknown): { status: 'ok'; p: Parts } | { status: 'usage_missing' | 'usage_invalid' | 'usage_incomplete' } {
  if (!obj(usage) || (!Object.keys(usage).length && !(Array.isArray(bad) && bad.length))) return { status: obj(usage) || usage === null || usage === undefined ? 'usage_missing' : 'usage_invalid' };
  const allowed = schema === 'chat' ? CHAT : RESP;
  if (!Array.isArray(bad) || bad.length) return { status: 'usage_invalid' };
  for (const [k, v] of Object.entries(usage)) if (!allowed.includes(k) || !whole(v)) return { status: 'usage_invalid' };
  const u = usage as Record<string, number>;
  if (schema === 'chat') {
    const P = u.prompt_tokens, O = u.completion_tokens, cached = u['prompt_tokens_details.cached_tokens'];
    if (P === undefined || O === undefined) return { status: 'usage_incomplete' };
    let H = u.prompt_cache_hit_tokens, M = u.prompt_cache_miss_tokens;
    if (H === undefined && M === undefined && cached !== undefined) { H = cached; M = P - cached; }
    if (H === undefined || M === undefined) return { status: 'usage_incomplete' };
    if (M < 0 || H + M !== P || (cached !== undefined && cached !== H) || (u.total_tokens !== undefined && u.total_tokens !== P + O) || (u['completion_tokens_details.reasoning_tokens'] ?? 0) > O) return { status: 'usage_invalid' };
    return { status: 'ok', p: { plain: M, hit: H, w30: 0, w12: 0, out: O, input: P, writesKnown: 'na' } };
  }
  const I = u.input_tokens, O = u.output_tokens, C = u['input_tokens_details.cached_tokens'];
  if (I === undefined || O === undefined || C === undefined) return { status: 'usage_incomplete' };
  const W = u['input_tokens_details.cache_write_tokens'], A = u['input_tokens_details.cache_write_tokens_details.ttl_30m_tokens'], B = u['input_tokens_details.cache_write_tokens_details.ttl_12h_tokens'];
  if (W === undefined && ((A ?? 0) > 0 || (B ?? 0) > 0)) return { status: 'usage_invalid' };
  if (W !== undefined && ((A ?? 0) > W || (B ?? 0) > W || (A !== undefined && B !== undefined && A + B !== W))) return { status: 'usage_invalid' };
  if (C + (W ?? 0) > I || (u.total_tokens !== undefined && u.total_tokens !== I + O) || (u['output_tokens_details.reasoning_tokens'] ?? 0) > O) return { status: 'usage_invalid' };
  const splitKnown = W !== undefined && (W === 0 || (A !== undefined && B !== undefined));
  return { status: 'ok', p: { plain: I - C - (W ?? 0), hit: C, w30: splitKnown ? A ?? 0 : 0, w12: splitKnown ? B ?? 0 : 0, out: O, input: I, writesKnown: splitKnown } };
}

const hhmm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** The rate key at one instant, or null (unknown tier, a calendar that does not cover the year). */
function keyAt(model: Obj, input: number, tier: unknown, t: number): string | null {
  const out: string[] = [];
  for (const dim of model.dimensions as string[]) {
    if (dim === 'time_window') {
      const spec = model.time_window as Obj, d = new Date(t), minute = d.getUTCHours() * 60 + d.getUTCMinutes(), date = d.toISOString().slice(0, 10);
      let name = spec.default as string;
      for (const w of spec.windows as Obj[]) {
        if (!(w.days as number[]).includes(d.getUTCDay())) continue;
        if (!(w.ranges as string[][]).some(([a, b]) => minute >= hhmm(a) && minute < hhmm(b))) continue;
        const cal = w.except_calendar ? (spec.calendars as Record<string, Obj> | undefined)?.[w.except_calendar as string] : undefined;
        if (w.except_calendar && !(cal && (cal.years_covered as number[]).includes(d.getUTCFullYear()))) return null;
        if (cal && (cal.dates as string[]).includes(date)) continue;
        name = w.name as string; break;
      }
      out.push(name);
    } else if (dim === 'service_tier') {
      const m = (model.service_tiers as Record<string, string>)[String(tier)];
      if (typeof tier !== 'string' || !m) return null;
      out.push(m);
    } else {
      const t2 = (model.context_tiers as Obj[]).find(c => c.max_input_tokens === undefined || input <= (c.max_input_tokens as number));
      if (!t2) return null;
      out.push(t2.name as string);
    }
  }
  return out.join('/') || 'default';
}

/** Transport-side evidence of one transmission (shared as data: what the authority's files say, not a formula). */
export interface RecountProof { proven_not_sent: boolean; late_row: Obj | null }

function price(sent: Obj, done: Obj, table: Obj, proof: RecountProof | undefined): Recounted {
  const none = (status: string): Recounted => ({ status, cost: null, currency: null, rate_key: null });
  if (done.outcome === 'not_sent') {
    // Review r7 §2.3: "not sent" only with the transport side's evidence and no trace of a reply.
    const traces = ['http_status', 'response_sha256', 'response_id', 'usage'].some(k => done[k] !== null && done[k] !== undefined);
    return proof?.proven_not_sent && !traces ? { status: 'not_sent', cost: 0n, currency: null, rate_key: null } : none('unknown');
  }
  const binding = (BILLING_BINDINGS as Record<string, { price_provider: string; usage_schema: string }>)[String(sent.provider)];
  const schema = binding?.usage_schema === 'openai-responses/usage-v1' ? 'responses' : binding ? 'chat' : null;
  if (!schema) return none(done.usage === null || done.usage === undefined ? 'usage_missing' : 'usage_invalid');
  const got = parts(schema, done.usage, done.usage_bad ?? []);
  if (got.status !== 'ok') return none(got.status);
  const p = got.p, model = (table.models as Record<string, Obj>)[String(sent.model_requested)];
  if (!model || model.provider !== binding.price_provider) return none('price_unresolved');
  const reported = done.model_reported;
  if (typeof reported !== 'string' || (reported !== sent.model_requested && !((model.reported_models as string[] | undefined) ?? []).includes(reported))) return none('price_unresolved');
  const rates = model.rates as Record<string, Obj>;
  const hasWriteRates = Object.values(rates).some(r => r.input_cache_write_30m !== undefined || r.input_cache_write_12h !== undefined);
  if (p.writesKnown === false && hasWriteRates) return none('usage_incomplete');
  const a = Date.parse(String(sent.sent_at)), b = Date.parse(String(done.received_at));
  if (!(a <= b)) return none('price_unresolved');
  let key: string | null;
  if (typeof done.provider_created_at === 'string' && done.provider_created_at) {
    const t = Date.parse(done.provider_created_at);
    if (!(t >= a - SKEW && t <= b + SKEW)) return none('price_unresolved');
    key = keyAt(model, p.input, done.service_tier, t);
  } else {
    if (b - a > MAX_WINDOW) return none('price_unresolved');
    const keys = new Set<string | null>();
    for (let t = a; ; t = Math.min(b, (Math.floor(t / 60_000) + 1) * 60_000)) { keys.add(keyAt(model, p.input, done.service_tier, t)); if (t >= b) break; }
    key = keys.size === 1 ? [...keys][0] : null;
  }
  if (key === null || !rates[key]) return none('price_unresolved');
  let cost = 0n;
  for (const [count, name] of [[p.plain, 'input_plain'], [p.hit, 'input_cache_hit'], [p.w30, 'input_cache_write_30m'], [p.w12, 'input_cache_write_12h'], [p.out, 'output']] as const) {
    if (!count) continue;
    const r = nano(rates[key][name]);
    if (r === null) return none('price_unresolved');
    cost += BigInt(count) * r;
  }
  return { status: 'priced', cost, currency: String(model.currency), rate_key: key };
}

/**
 * Recounts every request row of the run (rows of every shard, any order). proofs: per request id, what the transport
 * side recorded (review r7 §2.3). Events: the route's settlement id when the reply carried one, else the response id;
 * an event of several transmissions is never priced (no settlement evidence that it was billed once).
 */
export function recount(shards: Array<{ shard: string; rows: unknown[]; proofs?: ReadonlyMap<string, RecountProof> }>, table: unknown): Recount {
  const transmissions = new Map<string, Recounted>(), groups = new Map<string, Array<{ sent: Obj; done?: Obj; r: Recounted }>>();
  for (const { rows, proofs } of shards) {
    const done = new Map<string, Obj>();
    for (const row of rows) if (obj(row) && row.phase === 'completed' && !done.has(String(row.request_id))) done.set(String(row.request_id), row);
    for (const sent of rows) {
      if (!obj(sent) || sent.phase !== 'sent') continue;
      const proof = proofs?.get(String(sent.request_id));
      const d = done.get(String(sent.request_id)) ?? (proof?.late_row ?? undefined);
      const r = d ? price(sent, d, table as Obj, proof) : proof?.proven_not_sent ? { status: 'not_sent', cost: 0n, currency: null, rate_key: null } : { status: 'unknown', cost: null, currency: null, rate_key: null };
      transmissions.set(String(sent.request_id), r);
      const billing = d && typeof d.billing_event_id === 'string' && d.billing_event_id ? d.billing_event_id : null;
      const key = billing ? `${sent.provider}\0billing\0${billing}` : d && r.status !== 'unknown' && typeof d.response_id === 'string' && d.response_id ? `${sent.provider}\0${sent.model_requested}\0${d.response_id}` : `request\0${sent.request_id}`;
      groups.set(key, [...(groups.get(key) ?? []), { sent, done: r.status === 'unknown' ? undefined : d, r }]);
    }
  }
  const events = new Map<string, RecountEvent>(), cells = new Map<string, Map<string, bigint>>();
  const FIELDS = ['model_reported', 'service_tier', 'provider_created_at', 'system_fingerprint', 'http_status', 'outcome', 'finish'];
  for (const [key, members] of groups) {
    const attempts = new Set(members.map(m => String(m.sent.attempt_id)));
    const cell = attempts.size === 1 ? String(members[0].sent.cell) : null;
    let state: string, chosen: Recounted | null = null;
    if (members.length === 1) { state = members[0].r.status; chosen = members[0].r; }
    else {
      const disagree = FIELDS.some(f => new Set(members.map(m => m.done?.[f]).filter(v => v !== null && v !== undefined).map(v => JSON.stringify(v))).size > 1);
      const usages = members.filter(m => obj(m.done?.usage) && Object.keys(m.done!.usage as Obj).length).map(m => JSON.stringify(Object.entries(m.done!.usage as Obj).sort(([x], [y]) => (x < y ? -1 : 1))));
      state = disagree || new Set(usages).size > 1 ? 'conflict' : 'attribution_pending';
    }
    const cost = state === 'priced' || state === 'not_sent' ? chosen?.cost ?? null : null, currency = state === 'priced' ? chosen?.currency ?? null : null;
    events.set(key, { state, cost, currency, cell });
    if (state === 'priced' && cell && cost !== null && currency) {
      const totals = cells.get(cell) ?? cells.set(cell, new Map()).get(cell)!;
      totals.set(currency, (totals.get(currency) ?? 0n) + cost);
    }
  }
  return { transmissions, events, cells };
}
