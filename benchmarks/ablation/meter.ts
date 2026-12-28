import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sendOp, type EffectAuthority } from './authority.js';
import { StaleEpochError } from './claims.js';
import { NO_FAULTS, type Faults } from './faults.js';
import { sha256, type ShardLedger } from './ledger.js';
import { costOf, type CostStatus } from './costs.js';
import type { PriceTable } from './prices.js';
import { ProviderError, type ModelProvider, type ModelReply, type ModelRequest, type ReplyMeta, type WireRequest } from './providers/types.js';

/**
 * ProviderMeter: every provider call gets a local request id before it is sent. A "sent" row is written (and fsynced)
 * before the request leaves (a pre-registration, not a billing receipt), a "completed" row after: a crash in between
 * leaves a request whose cost is unknown (cost state "unknown"), which blocks unit costs instead of being read as free.
 * Rows carry sizes and hashes, never request or response bodies or credentials. Duplicates are not decided here but
 * over the whole run (costs.requestFacts).
 */

export interface RequestContext { attempt_id: string; cell: string; turn: number }
export interface RetryPolicy { maxRetries: number; backoffMs: number[] }
/** The attempt clock (stepRunner.Deadline): one clock for requests, actions, waits and replies (review r6 §2.5). */
export interface Clock { readonly signal: AbortSignal; expired(): boolean }
const NO_CLOCK: Clock = { signal: new AbortController().signal, expired: () => false };
/** A bare AbortSignal is a clock that expires when it aborts. */
const clockOf = (c: Clock | AbortSignal): Clock => 'expired' in c ? c : { signal: c, expired: () => c.aborted };

export interface SentRow {
  phase: 'sent'; request_id: string; parent_request_id: string | null; attempt_id: string; cell: string; turn: number; retry: number;
  provider: ModelProvider['kind']; synthetic: boolean; model_requested: string; sent_at: string; request_bytes: number; request_sha256: string;
}

export interface CompletedRow {
  phase: 'completed'; request_id: string; attempt_id: string; cell: string; received_at: string; duration_ms: number;
  /** not_sent: pre-registered, then the attempt clock had run out before it left (nothing was sent, nothing billed). */
  outcome: 'ok' | 'not_sent' | ProviderError['kind']; http_status: number | null; error: string | null; retryable: boolean | null;
  /** The reply arrived after the attempt deadline: its cost stays, its content is not acted on. */
  late: boolean;
  response_bytes: number | null; response_sha256: string | null;
  response_id: string | null; model_reported: string | null; system_fingerprint: string | null; service_tier: string | null; provider_created_at: string | null;
  /** Review r7 §2.3, §5 row 2: the reply's id headers (whitelist), and the route's settlement id (the billing event identity). */
  response_ids?: Record<string, string>; billing_event_id?: string | null;
  finish: string | null; finish_detail: string | null; tool_calls: number; dropped_tool_calls: number;
  /** Whitelisted usage fields that are non-negative whole numbers; usage_bad: whitelisted paths with any other value. */
  usage: Record<string, number> | null; usage_bad: string[]; usage_missing: boolean; usage_notes: string[];
  tokens: { input_plain: number; input_cache_hit: number; input_cache_write_30m: number; input_cache_write_12h: number; output: number; input_total: number } | null;
  reasoning_tokens: number | null;
  /** costs.costOf over this row's own fields (nano-currency as a decimal integer string); recomputed, never trusted. */
  cost_status: CostStatus; cost_nano: string | null; currency: string | null; rate_key: string | null;
  price_table: string; priced_at: string | null; priced_at_source: 'provider' | 'request_window' | null; price_note: string | null;
}

export type RequestRow = SentRow | CompletedRow;

export class ProviderMeter {
  constructor(private readonly ledger: ShardLedger, private readonly prices: { table: PriceTable }, private readonly now = () => new Date(), private readonly faults: Faults = NO_FAULTS, private readonly authority?: EffectAuthority) {}

  /**
   * One provider request, metered. The sent row is written (and fenced: a stale session writes nothing and sends
   * nothing) before the request leaves. Review r7 §2.1: the transmission is then registered with the session's effect
   * authority under its operation key (attempt, turn, retry) and transmitted only after the authority's go, which
   * checks the shard epoch again right before the transport is called; a session that lost its shard in between records
   * the fate not_sent (transport-side evidence that nothing left) and sends nothing. The attempt clock is checked after
   * the pre-registration (expired: nothing is sent, the row and the fate say not_sent) and again when the reply arrives
   * (expired: the reply is kept with its cost and marked late; the caller does not act on it). Throws ProviderError
   * after writing its row.
   */
  async send(provider: ModelProvider, request: ModelRequest, ctx: RequestContext & { retry: number; parent: string | null }, clockOrSignal: Clock | AbortSignal = NO_CLOCK): Promise<{ reply: ModelReply; request_id: string; duration_ms: number; late: boolean }> {
    const clock = clockOf(clockOrSignal);
    const request_id = randomUUID(), wire = provider.encode(request), sent_at = this.now().toISOString(), request_sha256 = sha256(wire.body);
    this.ledger.write('requests', {
      phase: 'sent', request_id, parent_request_id: ctx.parent, attempt_id: ctx.attempt_id, cell: ctx.cell, turn: ctx.turn, retry: ctx.retry,
      provider: provider.kind, synthetic: provider.synthetic, model_requested: provider.model, sent_at,
      request_bytes: Buffer.byteLength(wire.body), request_sha256
    } satisfies SentRow, true);
    this.faults.at('request.sent');
    const op = sendOp(ctx.attempt_id, ctx.turn, ctx.retry);
    const begun = this.authority?.begin({ kind: 'send', op, attempt_id: ctx.attempt_id, cell: ctx.cell, payload_sha256: request_sha256, request_id });
    if (begun && !begun.ok) {
      if (begun.why === 'stale') throw new StaleEpochError(`request ${request_id} (${op}): the session's shard epoch is no longer current (lost after the pre-registration); nothing was sent`);
      throw new Error(`request ${op} was already registered (${begun.existing?.request_id ?? 'unknown'}, ${begun.fate?.fate ?? 'no fate'}); one transmission per operation, nothing was sent`);
    }
    const ticket = begun?.ticket;
    if (clock.expired()) {
      const failure = new ProviderError('timeout', 'the attempt deadline passed before the request left; nothing was sent', null, false);
      if (ticket) this.authority!.finish(ticket, 'not_sent', { request_id, reason: 'deadline' });
      this.ledger.write('requests', this.completedRow(provider, { request_id, ctx, sent_at, duration_ms: 0, received: this.now(), status: null, body: null, failure, usageRaw: undefined, meta: {}, late: false, notSent: true }));
      throw Object.assign(failure, { request_id, duration_ms: 0, notSent: true });
    }
    if (ticket) this.authority!.go(ticket);
    const result = await this.transmit(provider, wire, clock, { request_id, ctx, sent_at });
    if (ticket) {
      // The completed row is written by a session that still holds its shard; otherwise only the fate records it.
      try { this.ledger.write('requests', result.row); } catch (err) {
        if (err instanceof StaleEpochError) this.authority!.finish(ticket, 'completed', { request_id, response_sha256: result.row.response_sha256, late_row: result.row });
        throw err;
      }
      this.authority!.finish(ticket, 'completed', { request_id, response_sha256: result.row.response_sha256 });
    } else this.ledger.write('requests', result.row);
    this.faults.at('request.completed');
    if (result.failure) throw Object.assign(result.failure, { request_id, duration_ms: result.row.duration_ms });
    return { reply: result.reply!, request_id, duration_ms: result.row.duration_ms, late: result.row.late };
  }

  private async transmit(provider: ModelProvider, wire: WireRequest, clock: Clock, r: { request_id: string; ctx: RequestContext; sent_at: string }): Promise<{ row: CompletedRow; reply?: ModelReply; failure?: ProviderError }> {
    const started = performance.now();
    let reply: ModelReply | undefined, usageRaw: unknown, failure: ProviderError | undefined, status: number | null = null, body: string | null = null, meta: Partial<ReplyMeta> = {};
    try {
      // Review r8 §4.1: the transport learns the local request id, so a spend reservation names its request.
      const response = await provider.send({ ...wire, request_id: r.request_id }, clock.signal);
      status = response.status; body = response.bodyText;
      ({ reply, usageRaw } = provider.decode(response));
      meta = reply.meta;
    } catch (err) {
      failure = err instanceof ProviderError ? err : new ProviderError('network', (err as Error)?.name ?? 'error');
      usageRaw = failure.usageRaw; meta = failure.meta ?? {};
      status ??= failure.status;
    }
    const duration_ms = Math.round(performance.now() - started), received = this.now(), late = clock.expired();
    return { row: this.completedRow(provider, { ...r, duration_ms, received, status, body, reply, failure, usageRaw, meta, late }), reply, failure };
  }

  private completedRow(provider: ModelProvider, r: { request_id: string; ctx: RequestContext; sent_at: string; duration_ms: number; received: Date; status: number | null; body: string | null; reply?: ModelReply; failure?: ProviderError; usageRaw: unknown; meta: Partial<ReplyMeta>; late: boolean; notSent?: boolean }): CompletedRow {
    const extract = r.usageRaw === undefined || r.usageRaw === null ? null : provider.extractUsage(r.usageRaw);
    const usage = extract ? extract.fields : null, usage_bad = extract?.bad ?? [];
    const meta = { response_id: r.meta.response_id ?? null, model_reported: r.meta.model_reported ?? null, system_fingerprint: r.meta.system_fingerprint ?? null, service_tier: r.meta.service_tier ?? null, provider_created_at: r.meta.created_at ?? null, response_ids: r.meta.response_ids ?? {}, billing_event_id: r.meta.billing_event_id ?? null };
    const cost = costOf({ provider: provider.kind, model_requested: provider.model, model_reported: meta.model_reported, sent_at: r.sent_at, received_at: r.received.toISOString(), provider_created_at: meta.provider_created_at, service_tier: meta.service_tier, usage, usage_bad, outcome: r.notSent ? 'not_sent' : undefined }, this.prices.table);
    return {
      phase: 'completed', request_id: r.request_id, attempt_id: r.ctx.attempt_id, cell: r.ctx.cell, received_at: r.received.toISOString(), duration_ms: r.duration_ms,
      outcome: r.notSent ? 'not_sent' : r.failure ? r.failure.kind : 'ok', http_status: r.status, error: r.failure ? r.failure.message.slice(0, 200) : null, retryable: r.failure ? r.failure.retryable : null, late: r.late,
      response_bytes: r.body === null ? null : Buffer.byteLength(r.body), response_sha256: r.body === null ? null : sha256(r.body),
      ...meta, finish: r.reply?.finish ?? null, finish_detail: r.meta.finish_detail ?? null, tool_calls: r.reply?.toolCalls.length ?? 0, dropped_tool_calls: r.meta.dropped_tool_calls ?? 0,
      usage, usage_bad, usage_missing: !usage || (!Object.keys(usage).length && !usage_bad.length), usage_notes: extract?.notes ?? [], tokens: cost.extract?.tokens ?? null, reasoning_tokens: extract?.reasoning_tokens ?? null,
      cost_status: cost.cost_status, cost_nano: cost.cost_nano, currency: cost.currency, rate_key: cost.rate_key, price_table: this.prices.table.version,
      priced_at: cost.priced_at, priced_at_source: cost.priced_at_source, price_note: cost.price_note
    };
  }

  /**
   * The shared retry policy: retryable failures get new request rows linked to the previous one. Backoff is measured
   * with the monotonic clock (what was actually slept); a cancel during backoff ends the retries at once.
   */
  async sendWithRetry(provider: ModelProvider, request: ModelRequest, ctx: RequestContext, policy: RetryPolicy, clockOrSignal: Clock | AbortSignal = NO_CLOCK) {
    const clock = clockOf(clockOrSignal);
    let parent: string | null = null, requests = 0, waitedMs = 0, backoffMs = 0;
    for (let retry = 0; ; retry++) {
      try {
        requests++;
        const result = await this.send(provider, request, { ...ctx, retry, parent }, clock);
        return { ...result, requests, waitedMs: waitedMs + result.duration_ms, backoffMs };
      } catch (err) {
        const failure = err as MeteredFailure;
        waitedMs += failure.duration_ms ?? 0;
        const give = (f: MeteredFailure) => Object.assign(f, { requests, waitedMs, backoffMs });
        if (!failure.retryable || retry >= policy.maxRetries || clock.expired() || clock.signal.aborted) throw give(failure);
        parent = failure.request_id ?? null;
        const planned = policy.backoffMs[Math.min(retry, policy.backoffMs.length - 1)] ?? 0, slept = performance.now();
        await sleep(planned, undefined, { signal: clock.signal }).catch(() => undefined);
        backoffMs += Math.round(performance.now() - slept);
        if (clock.signal.aborted || clock.expired()) throw give(failure);
      }
    }
  }
}

/** A provider failure after metering: which row it was, and totals across the retries. */
export type MeteredFailure = ProviderError & { request_id?: string; duration_ms?: number; requests?: number; waitedMs?: number; backoffMs?: number };
