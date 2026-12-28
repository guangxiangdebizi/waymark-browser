import type { SendProof } from './authority.js';
import { canonicalJson } from './canonical.js';
import type { CompletedRow, RequestRow, SentRow } from './meter.js';
import { priceRequest, type PriceTable } from './prices.js';
import { BILLING_BINDINGS } from './protocol.js';
import type { UsageExtract } from './providers/types.js';
import { validateFlatUsage } from './usage.js';

/**
 * The summariser's cost function and billing state machine (review r6 §2.2). verify-ledger checks every result
 * against an independent second implementation (recount.ts) that shares no formula with this file.
 *
 * Transmission (one sent row and its completed row): usage re-validated from the flattened row (usage.ts), priced
 * with the frozen table only for the price product its provider kind is bound to (protocol BILLING_BINDINGS), at the
 * provider's timestamp when it lies in the request window, else over the request window only when every rate boundary
 * inside it gives one rate. States: priced; not_sent (pre-registered, never left); usage_missing; usage_invalid;
 * usage_incomplete; price_unresolved; unknown (sent, never completed: the provider may have billed it).
 *
 * Billing event: transmissions with the same (provider, requested model, response id) are one event. It is priced once
 * only when every known field of its members agrees (otherwise conflict) and all members belong to one attempt
 * (otherwise attribution_pending): a collision is never resolved first come first served, so totals do not depend on
 * shard or row order. Three counts stay apart: transmissions with valid usage, events priced, events allocated to a
 * cell.
 */

export type CostStatus = 'priced' | 'not_sent' | 'usage_missing' | 'usage_invalid' | 'usage_incomplete' | 'price_unresolved';
export type TransmissionState = CostStatus | 'unknown';
export type EventState = TransmissionState | 'conflict' | 'attribution_pending';
/** Event states without a known cost: a summary with any of them gives no unit cost. */
export const GAP_STATES: readonly EventState[] = ['usage_missing', 'usage_invalid', 'usage_incomplete', 'price_unresolved', 'unknown', 'conflict', 'attribution_pending'];

export interface Costed {
  cost_status: CostStatus;
  /** Decimal integer string of nano-currency; null when not priced. */
  cost_nano: string | null;
  currency: string | null;
  rate_key: string | null;
  price_note: string | null;
  priced_at: string | null;
  priced_at_source: 'provider' | 'request_window' | null;
}

export interface CostInput {
  provider: string;
  model_requested: string;
  model_reported: string | null;
  sent_at: string;
  received_at: string;
  provider_created_at: string | null;
  service_tier: string | null;
  usage: Record<string, number> | null;
  usage_bad?: string[];
  outcome?: string;
}

const WRITE_COMPONENTS = ['input_cache_write_30m', 'input_cache_write_12h'] as const;
/** How far a provider timestamp may lie outside the local request window (clock skew between machines). */
export const PROVIDER_SKEW_MS = 300_000;

export function costOf(row: CostInput, table: PriceTable): Costed & { extract: UsageExtract | null } {
  const none = { cost_nano: null, currency: null, rate_key: null, priced_at: null, priced_at_source: null } as const;
  if (row.outcome === 'not_sent') return { ...none, cost_status: 'not_sent', cost_nano: '0', price_note: 'pre-registered, never sent', extract: null };
  if (row.usage === null || row.usage === undefined || (typeof row.usage === 'object' && !Object.keys(row.usage).length && !row.usage_bad?.length)) return { ...none, cost_status: 'usage_missing', price_note: null, extract: null };
  const extract = validateFlatUsage(row.provider, row.usage, row.usage_bad ?? []);
  if (extract.validity === 'invalid') return { ...none, cost_status: 'usage_invalid', price_note: extract.notes.join('; '), extract };
  if (extract.validity === 'incomplete' || !extract.tokens) return { ...none, cost_status: 'usage_incomplete', price_note: extract.notes.join('; ') || 'usage not priceable', extract };
  const unresolved = (reason: string) => ({ ...none, cost_status: 'price_unresolved' as const, price_note: reason, extract });
  const model = table.models[row.model_requested];
  if (!model) return unresolved(`model ${row.model_requested} is not in price table ${table.version}`);
  const binding = (BILLING_BINDINGS as Record<string, { price_provider: string }>)[row.provider];
  if (!binding || model.provider !== binding.price_provider) return unresolved(`provider ${row.provider} is bound to price product ${binding?.price_provider ?? 'none'}, the table prices ${row.model_requested} as ${model.provider}`);
  if (row.model_reported === null) return unresolved('the provider did not report the model');
  if (row.model_reported !== row.model_requested && !(model.reported_models ?? []).includes(row.model_reported)) return unresolved(`reported model ${row.model_reported} is not ${row.model_requested} nor one of its listed reported names`);
  if (extract.writes !== 'reported' && extract.writes !== 'not_applicable' && Object.values(model.rates).some(rates => WRITE_COMPONENTS.some(c => rates[c] !== undefined))) {
    return { ...none, cost_status: 'usage_incomplete', price_note: `cache writes ${extract.writes.replace(/_/g, ' ')} for a model with write rates`, extract };
  }
  const sent = Date.parse(row.sent_at), received = Date.parse(row.received_at);
  if (Number.isNaN(sent) || Number.isNaN(received) || received < sent) return unresolved('the request window is not a valid time interval');
  let priced, pricedAt: string, source: Costed['priced_at_source'];
  if (row.provider_created_at) {
    const at = Date.parse(row.provider_created_at);
    if (Number.isNaN(at) || at < sent - PROVIDER_SKEW_MS || at > received + PROVIDER_SKEW_MS) return unresolved('the provider timestamp lies outside the request window');
    priced = priceRequest(table, row.model_requested, extract.tokens, { priced_at: row.provider_created_at, service_tier: row.service_tier });
    pricedAt = row.provider_created_at; source = 'provider';
  } else {
    priced = priceRequest(table, row.model_requested, extract.tokens, { from: row.sent_at, to: row.received_at, service_tier: row.service_tier });
    if (priced.status !== 'priced') return unresolved(`no provider timestamp, and ${priced.reason}`);
    pricedAt = row.received_at; source = 'request_window';
  }
  if (priced.status !== 'priced') return unresolved(priced.reason);
  return { cost_status: 'priced', cost_nano: priced.cost_nano.toString(), currency: priced.currency, rate_key: priced.rate_key, price_note: null, priced_at: pricedAt, priced_at_source: source, extract };
}

export interface TransmissionFact {
  request_id: string;
  shard: string;
  attempt_id: string;
  cell: string;
  turn: number;
  provider: string;
  synthetic: boolean;
  /** A completed row exists. */
  completed: boolean;
  /** A reply arrived (a model reply turn, whatever its cost state). */
  replied: boolean;
  /** The usage it carried, re-validated: valid (complete), invalid, incomplete, missing; none when not completed. */
  usage: 'valid' | 'invalid' | 'incomplete' | 'missing' | 'none';
  state: TransmissionState;
  cost: bigint | null;
  currency: string | null;
  rate_key: string | null;
  event: string;
  /** Stored cost fields that differ from the recomputation. */
  mismatch: string | null;
}

export interface EventFact {
  event: string;
  members: string[];
  attempts: string[];
  state: EventState;
  cost: bigint | null;
  currency: string | null;
  /** The one attempt (and cell) the event belongs to; null when its members span attempts. */
  allocated: { attempt_id: string; cell: string } | null;
  note: string | null;
}

export interface BillingFacts { transmissions: TransmissionFact[]; events: EventFact[] }

const STORED: Array<keyof Costed> = ['cost_status', 'cost_nano', 'currency', 'rate_key'];
/** Known fields every member of one billing event must agree on (null: not known). */
const EVENT_FIELDS: Array<keyof CompletedRow> = ['model_reported', 'service_tier', 'provider_created_at', 'system_fingerprint', 'http_status', 'outcome', 'finish'];

/**
 * The one billing-event identity (review r7 §2.3; protocol billing.events), shared as a rule with recount.ts: the
 * settlement id the route returned with the reply (billing_event_id: the gateway's request id) when there is one, else
 * the provider's response id; a transmission with neither is its own event. Local request ids never decide anything.
 */
export function eventKey(sent: SentRow, done: (CompletedRow & { billing_event_id?: string | null }) | undefined): string {
  if (done?.billing_event_id) return `${sent.provider}\0billing\0${done.billing_event_id}`;
  return done?.response_id ? `${sent.provider}\0${sent.model_requested}\0${done.response_id}` : `request\0${sent.request_id}`;
}

/** Transport-side evidence per request id (authority.sendProofs), from the same snapshot as the rows. */
export type SendProofs = ReadonlyMap<string, SendProof>;

/** Columns derived from usage: stored values must equal the recomputation (review r7 §2.3: tokens.output = -500). */
function derivedMismatch(done: CompletedRow, extract: UsageExtract | null): string[] {
  const out: string[] = [];
  if (canonicalJson(done.tokens ?? null) !== canonicalJson(extract?.tokens ?? null)) out.push('tokens');
  if ((done.reasoning_tokens ?? null) !== (extract?.reasoning_tokens ?? null)) out.push('reasoning_tokens');
  return out;
}

/**
 * The completed row a transmission is costed on, or why there is none. Review r7 §2.3 (fake not_sent): "not sent" is
 * believed only with the transport side's evidence (authority fate not_sent, or parked before its go marker) and a row
 * without any reply field; a sent row without a completed row is costed on the completed row the sending session could
 * only record with its fate (it had lost its shard), or not_sent with that evidence, else unknown.
 */
function costedRow(sent: SentRow, done: CompletedRow | undefined, proof: SendProof | undefined): { row?: CompletedRow; state?: TransmissionState; note?: string } {
  if (!done) {
    if (proof?.late_row) return { row: proof.late_row as unknown as CompletedRow };
    return proof?.proven_not_sent ? { state: 'not_sent', note: 'transport side: never sent' } : { state: 'unknown' };
  }
  if (done.outcome !== 'not_sent') return { row: done };
  const replied = done.http_status !== null || done.response_sha256 !== null || done.response_id !== null || (done.usage !== null && done.usage !== undefined);
  if (proof?.proven_not_sent && !replied) return { row: done };
  return { state: 'unknown', note: replied ? 'marked not_sent but it carries a reply' : 'marked not_sent without transport-side evidence' };
}

/** Every sent request of the run with its recomputed cost, and the billing events they form. */
export function billingFacts(shards: Array<{ shard: string; rows: RequestRow[]; proofs?: SendProofs }>, table: PriceTable): BillingFacts {
  const transmissions: TransmissionFact[] = [], byEvent = new Map<string, Array<{ fact: TransmissionFact; done?: CompletedRow }>>();
  for (const { shard, rows, proofs } of shards) {
    const completed = new Map<string, CompletedRow>();
    for (const row of rows) if (row.phase === 'completed' && !completed.has(row.request_id)) completed.set(row.request_id, row);
    for (const sent of rows.filter((row): row is SentRow => row.phase === 'sent')) {
      const chosen = costedRow(sent, completed.get(sent.request_id), proofs?.get(sent.request_id)), done = chosen.row, event = eventKey(sent, done);
      const base = { request_id: sent.request_id, shard, attempt_id: sent.attempt_id, cell: sent.cell, turn: sent.turn, provider: sent.provider, synthetic: sent.synthetic, event };
      let fact: TransmissionFact;
      if (!done) {
        const stored = completed.get(sent.request_id);
        fact = { ...base, completed: Boolean(stored), replied: false, usage: 'none', state: chosen.state!, cost: chosen.state === 'not_sent' ? 0n : null, currency: null, rate_key: null, mismatch: stored && stored.cost_status !== chosen.state ? `stored cost_status ${stored.cost_status}, but ${chosen.note}` : null };
      } else {
        const cost = costOf({ provider: sent.provider, model_requested: sent.model_requested, model_reported: done.model_reported, sent_at: sent.sent_at, received_at: done.received_at, provider_created_at: done.provider_created_at, service_tier: done.service_tier, usage: done.usage, usage_bad: done.usage_bad, outcome: done.outcome }, table);
        const differs = STORED.filter(key => (done as unknown as Record<string, unknown>)[key] !== cost[key]);
        const derived = derivedMismatch(done, cost.extract);
        const usage = !cost.extract ? (done.outcome === 'not_sent' ? 'none' : 'missing') : cost.extract.validity === 'complete' ? 'valid' : cost.extract.validity;
        fact = {
          ...base, completed: true, replied: done.outcome === 'ok', usage, state: cost.cost_status, cost: cost.cost_nano === null ? null : BigInt(cost.cost_nano), currency: cost.currency, rate_key: cost.rate_key,
          mismatch: differs.length || derived.length ? [differs.length ? `stored ${differs.map(k => `${k}=${JSON.stringify((done as unknown as Record<string, unknown>)[k])}`).join(', ')} but usage gives ${differs.map(k => JSON.stringify(cost[k])).join(', ')}` : '', derived.length ? `stored ${derived.join(', ')} differ from what its usage gives` : ''].filter(Boolean).join('; ') : null
        };
      }
      transmissions.push(fact);
      byEvent.set(event, [...(byEvent.get(event) ?? []), { fact, done }]);
    }
  }
  const events = [...byEvent.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([event, members]) => eventOf(event, members));
  return { transmissions, events };
}

/**
 * Review r7 §2.3: an event with one member is that transmission's state. Members that disagree on a known field or on
 * usage are a conflict; members that agree are still not priced: without settlement evidence nobody knows whether the
 * provider billed one event or several (and members in tiers or at instants that price differently would make the
 * choice of a member decide the price), so the event is attribution_pending. Local request ids never choose a member.
 */
function eventOf(event: string, members: Array<{ fact: TransmissionFact; done?: CompletedRow }>): EventFact {
  const ids = members.map(m => m.fact.request_id).sort(), attempts = [...new Set(members.map(m => m.fact.attempt_id))].sort();
  const allocated = attempts.length === 1 ? { attempt_id: attempts[0], cell: members[0].fact.cell } : null;
  const out = (state: EventState, from: TransmissionFact | null, note: string | null = null): EventFact => ({ event, members: ids, attempts, state, cost: state === 'priced' || state === 'not_sent' ? from?.cost ?? null : null, currency: state === 'priced' ? from?.currency ?? null : null, allocated, note });
  if (members.length === 1) return out(members[0].fact.state, members[0].fact);
  for (const field of EVENT_FIELDS) {
    const values = new Set(members.map(m => m.done?.[field]).filter(v => v !== null && v !== undefined).map(v => JSON.stringify(v)));
    if (values.size > 1) return out('conflict', null, `members disagree on ${field}`);
  }
  const withUsage = members.filter(m => m.done?.usage && Object.keys(m.done.usage).length);
  if (new Set(withUsage.map(m => canonicalJson(m.done!.usage))).size > 1) return out('conflict', null, 'members disagree on usage');
  return out('attribution_pending', null, `${members.length} transmissions in ${attempts.length} attempt(s) share one billing identity and no settlement evidence says it was billed once`);
}

/** Sum by currency of priced events, keyed by the allocated cell. */
export function allocatedTotals(events: EventFact[]): Map<string, Map<string, bigint>> {
  const out = new Map<string, Map<string, bigint>>();
  for (const e of events) {
    if (e.state !== 'priced' || !e.allocated || e.cost === null || !e.currency) continue;
    const cell = out.get(e.allocated.cell) ?? out.set(e.allocated.cell, new Map()).get(e.allocated.cell)!;
    cell.set(e.currency, (cell.get(e.currency) ?? 0n) + e.cost);
  }
  return out;
}
