import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalSha256, sha256 } from '../canonical.js';
import { createOnce } from '../claims.js';
import { JsonlAppender } from '../ledger.js';
import { boundViolations, quoteRequest, QuoteError, type Quote } from '../gateway/bound.js';
import { authorizationSha, resolveEndpoint, routeSeal, GatewayConfigError, type GatewayConfig } from '../gateway/config.js';
import { GATEWAY_MAPPING_V1, mappingSha, normalizeGateway, type FieldAudit, type UsageMapping } from '../gateway/normalize.js';
import { nanoPerToken } from '../prices.js';
import { encodeChatMessages, extractChatUsage } from './openaiChat.js';
import { idHeaders, ProviderError, type ModelProvider, type ModelReply, type ModelRequest, type Transport, type WireRequest, type WireResponse } from './types.js';

/**
 * The company gateway provider (review r6 §8; decision 6). Question: can a request reach DeepSeek Flash through the
 * company gateway, and only there, with every field it returns accounted for? Invariants:
 * - A separate provider kind ('gateway'); it has no default URL: the endpoint and the credential are environment
 *   variables named by a configuration outside the repository, read at send time (gateway/config.ts). A missing or
 *   refused configuration stops before anything is sent; there is no fallback to the official endpoint.
 * - Before every send: allowed path, authorization record present, the spend cap (fixed reference price) can take one
 *   more reservation. Redirects are never followed. The credential is only in the Authorization header.
 * - Replies are normalised field by field (gateway/normalize.ts); the field audit goes to its own sink, joined to the
 *   ledger row by the response body digest (response_sha256). No body text reaches an error message.
 */

export const CHAT_PATH = '/chat/completions';

/** One reservation of the spend cap (seq: its number in the route's spend ledger). */
export interface Reservation { seq: number; nano: bigint }

/** What a reservation and its settlement are linked to (review r8 §4.1: 授权 ID、路由/范围、价格版本、请求 ID). */
export interface ReservationLink {
  request_id: string | null; route_id: string; billing_scope_ref: string; authorization_sha256: string | null; price_basis_sha256: string; route_seal_sha256: string;
  quote_nano: string; input_bound: number; output_bound: number;
}

/**
 * Spend cap in the fixed reference price, per route: reserve before a send, settle after. Review r7 §5 row 2: the cap
 * holds across processes. With a ledger directory (the route config's spend_ledger, outside the repository) every
 * reservation is a numbered record created once (res-<n>.json) after reading all earlier ones, and every settlement its
 * own record (set-<n>.json): two processes that both saw n records race for n+1, one wins, the other reads again. The
 * total is every settled cost, plus every reservation not yet settled or settled with an unknown cost. Without a
 * directory (unit tests only) the guard is in memory.
 *
 * Review r8 §4.1: a reservation names the request, route, scope, authorization digest, price basis and route seal it
 * was taken for, and the worst-case quote it covers; every read of the ledger re-checks it (a settlement without its
 * reservation or for another request, two settlements of one reservation, a cost above the reservation) and refuses
 * the next reservation when anything is wrong. A halt (halt-<n>.json: model drift, a bound violation, a changed route,
 * an unknown cost under stop_on_unknown_cost) stops every later reservation of the route, in every process, until a
 * new spend ledger is authorised; it is never cleared automatically.
 */
export class SpendGuard {
  private spent = 0n;
  private reserved = 0n;
  private seq = 0;
  private readonly memHalts: Array<{ reason: string }> = [];
  constructor(readonly capNano: bigint, readonly reserveNano: bigint, private readonly rates: GatewayConfig['fixed_reference'], readonly dir?: string) {
    if (dir) mkdirSync(dir, { recursive: true });
  }

  private refuse(total: bigint): never { throw new ProviderError('network', `spend cap reached (fixed reference ${total} of ${this.capNano} nano USD); nothing was sent`, null, false); }

  /** What the route's ledger says now: highest record number, the committed total and what does not hold together. */
  private ledger(): { last: number; total: bigint; problems: string[] } {
    const records = new Map<number, { res?: { nano: bigint; request_id: string | null }; set?: { cost: bigint | null; request_id: string | null } }>();
    const problems: string[] = [];
    for (const name of readdirSync(this.dir!)) {
      const m = /^(res|set)-(\d{9})\.json$/.exec(name);
      if (!m) continue;
      const row = JSON.parse(readFileSync(join(this.dir!, name), 'utf8')) as { nano?: string; cost_nano?: string | null; request_id?: string | null };
      const seq = Number(m[2]), rec = records.get(seq) ?? {};
      if (m[1] === 'res') rec.res = { nano: BigInt(row.nano ?? '0'), request_id: row.request_id ?? null };
      else rec.set = { cost: row.cost_nano === null || row.cost_nano === undefined ? null : BigInt(row.cost_nano), request_id: row.request_id ?? null };
      records.set(seq, rec);
    }
    let total = 0n;
    const requests = new Map<string, number>();
    for (const [seq, rec] of records) {
      if (!rec.res) { problems.push(`settlement ${seq} has no reservation`); continue; }
      if (rec.res.request_id) { if (requests.has(rec.res.request_id)) problems.push(`request ${rec.res.request_id} holds reservations ${requests.get(rec.res.request_id)} and ${seq}`); requests.set(rec.res.request_id, seq); }
      if (rec.set && rec.set.request_id !== rec.res.request_id) problems.push(`settlement ${seq} names request ${rec.set.request_id}, its reservation ${rec.res.request_id}`);
      if (rec.set?.cost !== undefined && rec.set.cost !== null && rec.set.cost > rec.res.nano) problems.push(`settlement ${seq}: cost ${rec.set.cost} above its reservation ${rec.res.nano}`);
      total += rec.set === undefined || rec.set.cost === null ? rec.res.nano : rec.set.cost;
    }
    return { last: Math.max(0, ...records.keys()), total, problems };
  }

  /** Why the route is halted, if it is (every halt record, in name order). */
  haltReason(): string | null {
    if (!this.dir) return this.memHalts.length ? this.memHalts.map(h => h.reason).join('; ') : null;
    const halts = readdirSync(this.dir).filter(n => /^halt-[\w-]+\.json$/.test(n)).sort();
    if (!halts.length) return null;
    return halts.map(n => { try { return String((JSON.parse(readFileSync(join(this.dir!, n), 'utf8')) as { reason?: string }).reason ?? n); } catch { return `${n} (unreadable)`; } }).join('; ');
  }

  /** Halts the route (review r8 §5 row 2: 自动中止); evidence carries ids and digests only, never body text. */
  halt(reason: string, evidence: Record<string, unknown> = {}): void {
    if (!this.dir) { this.memHalts.push({ reason }); return; }
    createOnce(join(this.dir, `halt-${Date.now()}-${randomUUID()}.json`), JSON.stringify({ reason, evidence, pid: process.pid, at: new Date().toISOString() }) + '\n');
  }

  /** Re-reads the ledger (a restart starts here too): what does not hold together. */
  audit(): string[] { return this.dir ? this.ledger().problems : []; }

  reserve(link?: ReservationLink): Reservation {
    const halted = this.haltReason();
    if (halted) throw new ProviderError('network', `the route is halted (${halted}); nothing was sent`, null, false);
    if (link && BigInt(link.quote_nano) > this.reserveNano) throw new ProviderError('network', `worst-case quote ${link.quote_nano} exceeds the reservation ${this.reserveNano} nano USD: the request's cost is not bounded by it; nothing was sent`, null, false);
    if (!this.dir) {
      if (this.spent + this.reserved + this.reserveNano > this.capNano) this.refuse(this.spent + this.reserved);
      this.reserved += this.reserveNano;
      return { seq: ++this.seq, nano: this.reserveNano };
    }
    for (let tries = 0; tries < 10_000; tries++) {
      const { last, total, problems } = this.ledger();
      if (problems.length) throw new ProviderError('network', `the spend ledger does not hold together (${problems.slice(0, 3).join('; ')}); nothing was sent`, null, false);
      if (total + this.reserveNano > this.capNano) this.refuse(total);
      const seq = last + 1;
      if (createOnce(join(this.dir, `res-${String(seq).padStart(9, '0')}.json`), JSON.stringify({ seq, nano: String(this.reserveNano), ...link, pid: process.pid, at: new Date().toISOString() }) + '\n')) return { seq, nano: this.reserveNano };
    }
    throw new ProviderError('network', 'the spend ledger is contended; nothing was sent', null, false);
  }

  /** Settles a reservation with the fixed reference cost of valid usage, or keeps the whole reservation when unknown. */
  settle(reservation: Reservation, cost: bigint | null, link: { request_id?: string | null; billing_event_id?: string | null; violations?: string[] } = {}): void {
    if (!this.dir) { this.reserved -= reservation.nano; this.spent += cost ?? reservation.nano; return; }
    createOnce(join(this.dir, `set-${String(reservation.seq).padStart(9, '0')}.json`), JSON.stringify({ seq: reservation.seq, cost_nano: cost === null ? null : String(cost), request_id: link.request_id ?? null, billing_event_id: link.billing_event_id ?? null, violations: link.violations ?? [], at: new Date().toISOString() }) + '\n');
  }

  fixedReference(t: { hit: number; miss: number; out: number }): bigint {
    return BigInt(t.hit) * nanoPerToken(this.rates.input_cache_hit) + BigInt(t.miss) * nanoPerToken(this.rates.input_plain) + BigInt(t.out) * nanoPerToken(this.rates.output);
  }

  get total(): { spent: bigint; reserved: bigint } {
    if (!this.dir) return { spent: this.spent, reserved: this.reserved };
    return { spent: this.ledger().total, reserved: 0n };
  }
}

/** The route's guard: its spend ledger is shared by every process that uses the route (review r7 §5 row 2). */
export function guardFor(config: GatewayConfig): SpendGuard {
  return new SpendGuard(BigInt(config.spend_cap.reference_nano), BigInt(config.spend_cap.reserve_per_request_nano), config.fixed_reference, config.spend_ledger);
}

/** Review r7 §5 row 2: the field record is a shard log (shards/w<i>/gateway/usage_map.jsonl), sealed with the ledger. */
export const FIELD_RECORD = join('gateway', 'usage_map.jsonl');
export function fieldRecordSink(shardDir: string, extra: Record<string, unknown>): (record: GatewayAuditRecord) => void {
  return record => { const writer = new JsonlAppender(join(shardDir, FIELD_RECORD)); try { writer.append({ ...record, ...extra }, true); } finally { writer.close(); } };
}

export interface GatewayAuditRecord {
  schema: 'wm-gateway-usage-map/1';
  /** Joins the ledger's completed row (response_sha256) and, review r8 §4.1, its local request id (request_id). */
  body_sha256: string; request_id: string | null; received_at: string; http_status: number; route_id: string; billing_scope_ref: string;
  ids: { gateway_request: string | null; gateway_response: string | null; upstream_request: string | null; upstream_response: string | null };
  model_reported: string | null; model_drift: boolean; mapping_version: string; mapping_sha: string;
  fields: FieldAudit[];
}

export interface GatewayOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  mapping?: UsageMapping;
  guard?: SpendGuard;
  audit?: (record: GatewayAuditRecord) => void;
  /**
   * Review r8 §4.1: the route seal frozen in the run record. With it every send re-reads the configuration (reload) and
   * sends nothing, and halts the route, when the seal differs.
   */
  seal?: string;
  reload?: () => GatewayConfig;
}

/** What the transport hands decode besides the body: the reservation, the quote and the local request id. */
type GatewayWireResponse = WireResponse & { headers: Record<string, string>; reservation: Reservation; quote: Quote; request_id: string | null };

/** The digest of the prices a quote and a settlement are computed with (review r8 §4.1: 价格版本). */
export const priceBasisSha = (config: GatewayConfig) => canonicalSha256({ fixed_reference: config.fixed_reference, request_bound: config.request_bound });

export class GatewayProvider implements ModelProvider {
  readonly kind = 'gateway' as const;
  readonly model: string;
  readonly synthetic: boolean;
  readonly send: Transport;
  private readonly mapping: UsageMapping;
  private readonly env: NodeJS.ProcessEnv;
  private readonly guard: SpendGuard;
  private readonly sealSha: string;

  constructor(private readonly config: GatewayConfig, private readonly options: GatewayOptions = {}) {
    this.mapping = options.mapping ?? GATEWAY_MAPPING_V1;
    if (config.mapping_version !== this.mapping.version || config.mapping_sha !== mappingSha(this.mapping)) throw new GatewayConfigError(`mapping drift: the route expects ${config.mapping_version} ${config.mapping_sha.slice(0, 12)}, the client has ${this.mapping.version} ${mappingSha(this.mapping).slice(0, 12)}`);
    this.sealSha = routeSeal(config).sha256;
    if (options.seal !== undefined && options.seal !== this.sealSha) throw new GatewayConfigError(`route ${config.route_id}: the configuration is not the route sealed in the run record`);
    this.model = config.model;
    this.synthetic = config.transport === 'loopback-stub';
    this.env = options.env ?? process.env;
    this.guard = options.guard ?? guardFor(config);
    this.send = (wire, signal) => this.transport(wire, signal);
  }

  encode(request: ModelRequest): WireRequest {
    // Review r8 §4.1: every request carries max_tokens (the route's bound; a run's sampling may only lower it).
    const maxTokens = Math.min(request.sampling.maxOutputTokens ?? this.config.request_bound.max_output_tokens, this.config.request_bound.max_output_tokens);
    const body = {
      model: this.model, messages: encodeChatMessages(request), stream: false, tool_choice: 'auto',
      tools: request.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
      thinking: { type: this.config.thinking },
      ...(request.sampling.temperature !== undefined ? { temperature: request.sampling.temperature } : {}),
      max_tokens: maxTokens
    };
    // The URL is resolved at send time (the base URL is never part of a ledger row or a request digest).
    return { url: CHAT_PATH, body: JSON.stringify(body) };
  }

  /** A failure that halts the route (and so the batch) before anything is sent. */
  private stop(reason: string, evidence: Record<string, unknown>): never {
    this.guard.halt(`route ${this.config.route_id}: ${reason}`, evidence);
    throw new ProviderError('network', `${reason}; the route is halted, nothing was sent`, null, false);
  }

  private async transport(wire: WireRequest, signal: AbortSignal): Promise<WireResponse> {
    if (!this.config.authorization) throw new ProviderError('network', `route ${this.config.route_id} has no authorization record; nothing was sent`, null, false);
    const request_id = wire.request_id ?? null;
    if (this.options.seal !== undefined) {
      let live: GatewayConfig;
      try { live = this.options.reload ? this.options.reload() : this.config; } catch (err) { this.stop(`the route configuration cannot be re-read (${(err as Error).message.slice(0, 120)})`, { request_id }); }
      if (routeSeal(live).sha256 !== this.options.seal) this.stop('the route configuration differs from the route sealed in the run record', { request_id, sealed: this.options.seal, live: routeSeal(live).sha256 });
    }
    let url: string;
    try { url = resolveEndpoint(this.config, wire.url, this.env); } catch (err) { throw new ProviderError('network', (err as Error).message, null, false); }
    const key = this.env[this.config.credential_ref];
    if (!key) throw new ProviderError('network', `${this.config.credential_ref} is not set; nothing was sent`, null, false);
    let quote: Quote;
    try { quote = quoteRequest(this.config, wire.body); } catch (err) { if (err instanceof QuoteError) throw new ProviderError('network', `${err.message}`, null, false); throw err; }
    const reservation = this.guard.reserve({
      request_id, route_id: this.config.route_id, billing_scope_ref: this.config.billing_scope_ref, authorization_sha256: authorizationSha(this.config), price_basis_sha256: priceBasisSha(this.config), route_seal_sha256: this.sealSha,
      quote_nano: quote.quote_nano.toString(), input_bound: quote.input_bound, output_bound: quote.output_bound
    });
    const timeout = AbortSignal.timeout(this.config.timeout_ms);
    const unknown = (why: string) => {
      this.guard.settle(reservation, null, { request_id });
      if (this.config.stop_on_unknown_cost) this.guard.halt(`route ${this.config.route_id}: the cost of request ${request_id ?? '(no id)'} is unknown (${why})`, { request_id });
    };
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: wire.body, signal: AbortSignal.any([signal, timeout]) });
    } catch (err) {
      unknown('no response');
      throw new ProviderError(timeout.aborted ? 'timeout' : 'network', `request failed before a response: ${(err as Error).name}`);
    }
    const headers = idHeaders(response.headers, this.config.id_headers);
    if (response.status >= 300 && response.status < 400) {
      unknown(`HTTP ${response.status}`);
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError('http', `HTTP ${response.status}: redirects are not followed`, response.status, false);
    }
    let bodyText: string;
    try { bodyText = await response.text(); } catch (err) {
      unknown('the body was cut');
      throw new ProviderError('stream_cut', `response body ended early: ${(err as Error).name}`, response.status);
    }
    const wireResponse: GatewayWireResponse = { status: response.status, bodyText, headers, reservation, quote, request_id };
    return wireResponse;
  }

  decode(response: WireResponse): { reply: ModelReply; usageRaw: unknown } {
    const headers = response.headers ?? {};
    const own = response as Partial<GatewayWireResponse>;
    const reservation = own.reservation, request_id = own.request_id ?? null;
    const received_at = new Date().toISOString(), body_sha256 = sha256(response.bodyText);
    const pick = (names: string[]) => names.map(n => headers[n]).find(Boolean) ?? null;
    let upstream: string | null = null;
    try { const id = JSON.parse(response.bodyText)?.[this.mapping.id_paths.upstream_response]; upstream = typeof id === 'string' ? id : null; } catch { upstream = null; }
    const ids = { gateway_request: pick(['x-request-id', 'x-gateway-request-id']), gateway_response: pick(['x-gateway-response-id']), upstream_request: pick(['x-upstream-request-id']), upstream_response: upstream };
    // Review r7 §2.3, §5 row 2: the route's own request id (the first id header the route config names) is the
    // settlement identity of this transmission; the ledger row carries it and every id header.
    const billing = { response_ids: headers, billing_event_id: headers[this.config.id_headers[0] ?? ''] ?? null };
    const n = normalizeGateway({ status: response.status, bodyText: response.bodyText, ids, received_at, body_sha256 }, this.mapping, this.config.allowed_reported_models);
    this.options.audit?.({ schema: 'wm-gateway-usage-map/1', body_sha256, request_id, received_at, http_status: response.status, route_id: this.config.route_id, billing_scope_ref: this.config.billing_scope_ref, ids, model_reported: n.model_reported, model_drift: n.model_drift, mapping_version: this.mapping.version, mapping_sha: mappingSha(this.mapping), fields: n.fields });
    // Review r8 §4.1 / §5 row 2: settle first (price and evidence are kept), then halt the route when the reply broke
    // its billing bound, came from another model snapshot, or (stop_on_unknown_cost) has no settled cost; such a reply
    // is a failure that is not retried and dispatches nothing, and no later request of the route is sent.
    const halts: string[] = [];
    if (reservation !== undefined) {
      const x = n.usage ? extractChatUsage(n.usage) : null;
      const tokens = x?.validity === 'complete' && x.tokens ? { hit: x.tokens.input_cache_hit, miss: x.tokens.input_plain, out: x.tokens.output } : null;
      const cost = tokens ? this.guard.fixedReference(tokens) : null;
      const violations = tokens && cost !== null && own.quote ? boundViolations(own.quote, tokens, cost, reservation.nano) : [];
      this.guard.settle(reservation, cost, { request_id, billing_event_id: billing.billing_event_id, violations });
      if (violations.length) halts.push(`billing bound violated (${violations.join('; ')})`);
      if (cost === null && this.config.stop_on_unknown_cost) halts.push(`the cost is unknown (usage ${x ? x.validity : 'missing'})`);
    }
    if (n.model_drift) halts.push(`reported model ${n.model_reported} is not an allowed snapshot (${this.config.allowed_reported_models.join(', ')})`);
    if (halts.length) this.guard.halt(`route ${this.config.route_id}, request ${request_id ?? '(no id)'}: ${halts.join('; ')}`, { request_id, body_sha256, billing_event_id: billing.billing_event_id, model_reported: n.model_reported });
    const failure = halts.length ? { kind: 'decode' as const, message: `${halts.join('; ')}: the route is halted, nothing of this reply is dispatched`, retryable: false } : n.error;
    if (failure) {
      const error = new ProviderError(failure.kind, failure.message, response.status, failure.retryable);
      error.usageRaw = n.usage;
      error.meta = { response_id: upstream, model_reported: n.model_reported, ...billing };
      throw error;
    }
    return { reply: { ...n.reply!, meta: { ...n.reply!.meta, ...billing } }, usageRaw: n.usage };
  }

  extractUsage(usageRaw: unknown) { return extractChatUsage(usageRaw); }
}
