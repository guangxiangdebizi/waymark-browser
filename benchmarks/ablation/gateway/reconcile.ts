import { nanoPerToken } from '../prices.js';
import { validateFlatUsage } from '../usage.js';
import type { GatewayConfig } from './config.js';

/**
 * Gateway cost columns (review r6 §8 G2). Question: what did the gateway requests cost, in four accounts that are
 * never mixed? (1) the gateway's own usage as normalised, (2) one fixed reference price for every request (DeepSeek
 * off-peak), (3) the official time-of-day reference price (the ledger row's cost, from the frozen table), (4) the
 * verifiable company settlement from billing events: left empty (null) whenever the bill does not close — a request
 * without exactly one settled event, an event without exactly one request, a pending or disputed event, or another
 * currency without conversion evidence. No difference is computed across currencies.
 *
 * Review r8 §4.1 (两请求对一张账单仍 closed=true): settlement is unique in both directions and conserved. Billing rows
 * are first reduced to events by (billing scope, event key): identical copies are one event, copies that differ are
 * ambiguous; an event of another scope is not this route's. Then every request must match exactly one event and every
 * event exactly one request; a request sharing its event with another, or an event matched by two requests, settles
 * neither (pending). The bill closes only when nothing is pending and the per-request settlements add up to the events'
 * amounts in every currency.
 */

export interface GatewayLedgerRow {
  request_id: string;
  /** completed row fields (ledger requests.jsonl) */
  outcome: string; usage: Record<string, number> | null; usage_bad: string[];
  cost_status: string; cost_nano: string | null; currency: string | null;
  /** the gateway request id from the usage-map record joined on response_sha256 (null when the gateway gave none) */
  gateway_request_id: string | null;
}

export interface BillingEvent { billing_scope_ref: string; event_key: string; gateway_request_id: string; currency: string; amount_nano: string; status: 'settled' | 'pending' | 'disputed'; voucher_ref: string }

export interface ReconciledRequest {
  request_id: string;
  tokens: { hit: number; miss: number; out: number } | null;
  usage_state: 'valid' | 'invalid' | 'incomplete' | 'missing';
  fixed_reference_nano: string | null;
  time_of_day_nano: string | null; time_of_day_state: string;
  settlement_nano: string | null; settlement_event: string | null;
}

export interface Reconciliation {
  requests: ReconciledRequest[];
  totals: {
    requests: number; usage_valid: number;
    fixed_reference: { currency: 'USD'; nano: string; covered: number; missing: number };
    time_of_day: { currency: string | null; nano: string; covered: number; missing: number };
    settlement: { closed: boolean; by_currency: Record<string, string> | null; difference_to_fixed_nano: string | null; reasons: string[] };
  };
}

export function reconcile(rows: GatewayLedgerRow[], billing: BillingEvent[] | null, fixed: GatewayConfig['fixed_reference'], scope: string): Reconciliation {
  const rate = { hit: nanoPerToken(fixed.input_cache_hit), miss: nanoPerToken(fixed.input_plain), out: nanoPerToken(fixed.output) };
  const out: ReconciledRequest[] = [];
  let fixedTotal = 0n, fixedCovered = 0, todTotal = 0n, todCovered = 0;
  const todCurrencies = new Set<string>();
  for (const row of rows) {
    const x = row.usage ? validateFlatUsage('gateway', row.usage, row.usage_bad) : null;
    const usage_state = !x ? 'missing' : x.validity === 'complete' ? 'valid' : x.validity;
    const tokens = x?.validity === 'complete' && x.tokens ? { hit: x.tokens.input_cache_hit, miss: x.tokens.input_plain, out: x.tokens.output } : null;
    const fixedNano = tokens ? BigInt(tokens.hit) * rate.hit + BigInt(tokens.miss) * rate.miss + BigInt(tokens.out) * rate.out : null;
    if (fixedNano !== null) { fixedTotal += fixedNano; fixedCovered++; }
    const tod = row.cost_status === 'priced' && row.cost_nano !== null ? BigInt(row.cost_nano) : null;
    if (tod !== null) { todTotal += tod; todCovered++; todCurrencies.add(row.currency!); }
    out.push({ request_id: row.request_id, tokens, usage_state, fixed_reference_nano: fixedNano?.toString() ?? null, time_of_day_nano: tod?.toString() ?? null, time_of_day_state: row.cost_status, settlement_nano: null, settlement_event: null });
  }
  const reasons: string[] = [];
  let byCurrency: Record<string, string> | null = null;
  if (!billing) reasons.push('no settlement evidence: company payment not claimed');
  else {
    // 1. Billing rows -> events, by (scope, event key); a copy that differs makes the event ambiguous.
    const events = new Map<string, BillingEvent>(), ambiguous = new Set<string>();
    for (const e of billing) {
      if (e.billing_scope_ref !== scope) { reasons.push(`${e.event_key}: billing scope ${e.billing_scope_ref} is not this route's (${scope})`); continue; }
      const seen = events.get(e.event_key);
      if (!seen) events.set(e.event_key, e);
      else if (JSON.stringify(seen) !== JSON.stringify(e)) ambiguous.add(e.event_key);
    }
    for (const key of ambiguous) reasons.push(`${key}: two different billing rows under one event key (pending)`);
    // 2. Both directions: request -> exactly one event, event -> exactly one request.
    const byGateway = new Map<string, string[]>();
    for (const e of events.values()) byGateway.set(e.gateway_request_id, [...(byGateway.get(e.gateway_request_id) ?? []), e.event_key]);
    const claimants = new Map<string, number[]>();
    const matchOf: Array<string | null> = rows.map((row, i) => {
      if (!row.gateway_request_id) { reasons.push(`${row.request_id}: no gateway request id to match a billing event`); return null; }
      const keys = byGateway.get(row.gateway_request_id) ?? [];
      if (keys.length !== 1) { reasons.push(`${row.request_id}: ${keys.length} billing events`); return null; }
      claimants.set(keys[0], [...(claimants.get(keys[0]) ?? []), i]);
      return keys[0];
    });
    for (const [key, who] of claimants) if (who.length > 1) reasons.push(`${key}: matched by ${who.length} requests (${who.map(i => rows[i].request_id).join(', ')}); pending, settles none of them`);
    for (const [i, key] of matchOf.entries()) {
      if (key === null || ambiguous.has(key) || (claimants.get(key)?.length ?? 0) !== 1) continue;
      const e = events.get(key)!;
      if (e.status !== 'settled') { reasons.push(`${e.event_key}: ${e.status}`); continue; }
      if (!/^\d+$/.test(e.amount_nano)) { reasons.push(`${e.event_key}: amount is not an integer amount`); continue; }
      out[i].settlement_nano = e.amount_nano; out[i].settlement_event = e.event_key;
    }
    for (const e of events.values()) if (!claimants.has(e.event_key)) reasons.push(`${e.event_key}: matches no request of this run`);
    // 3. Conservation: what the requests were settled with equals what the events bill, per currency.
    if (!reasons.length) {
      byCurrency = {};
      const settled: Record<string, bigint> = {};
      for (const e of events.values()) byCurrency[e.currency] = (BigInt(byCurrency[e.currency] ?? '0') + BigInt(e.amount_nano)).toString();
      for (const r of out) if (r.settlement_event) { const c = events.get(r.settlement_event)!.currency; settled[c] = (settled[c] ?? 0n) + BigInt(r.settlement_nano!); }
      const unbalanced = Object.keys(byCurrency).filter(c => (settled[c] ?? 0n).toString() !== byCurrency![c]);
      if (unbalanced.length || out.some(r => r.settlement_nano === null)) { reasons.push(`settlement does not conserve the billed amounts (${unbalanced.join(', ') || 'a request without settlement'})`); byCurrency = null; }
    }
  }
  const closed = byCurrency !== null;
  const sameCurrency = closed && Object.keys(byCurrency!).length === 1 && byCurrency!.USD !== undefined && fixedCovered === rows.length;
  if (closed && !sameCurrency) reasons.push('settlement in another currency (or a request without valid usage): no difference to the fixed reference');
  return {
    requests: out,
    totals: {
      requests: rows.length, usage_valid: out.filter(r => r.usage_state === 'valid').length,
      fixed_reference: { currency: 'USD', nano: fixedTotal.toString(), covered: fixedCovered, missing: rows.length - fixedCovered },
      time_of_day: { currency: todCurrencies.size === 1 ? [...todCurrencies][0] : null, nano: todTotal.toString(), covered: todCovered, missing: rows.length - todCovered },
      settlement: { closed, by_currency: byCurrency, difference_to_fixed_nano: sameCurrency ? (BigInt(byCurrency!.USD) - fixedTotal).toString() : null, reasons }
    }
  };
}
