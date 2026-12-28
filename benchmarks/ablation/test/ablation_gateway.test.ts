import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { preflight, repoRoot, validateRunConfig } from '../config.js';
import { billingFacts } from '../costs.js';
import { gatewayConfigProblems, GatewayConfigError, loadGatewayConfig, resolveEndpoint, type GatewayConfig } from '../gateway/config.js';
import { GATEWAY_MAPPING_V1, mappingSha, normalizeUsage, type UsageMapping } from '../gateway/normalize.js';
import { probeGateway } from '../gateway/probe.js';
import { reconcile, type GatewayLedgerRow } from '../gateway/reconcile.js';
import { ledgerPath, readRows, ShardLedger } from '../ledger.js';
import { ProviderMeter, type CompletedRow, type RequestRow } from '../meter.js';
import { writePlan } from '../plan.js';
import { loadPriceTable, type PriceTable } from '../prices.js';
import { GatewayProvider, SpendGuard, type GatewayAuditRecord } from '../providers/gateway.js';
import type { ModelRequest } from '../providers/types.js';
import { runWorker } from '../session.js';

/**
 * Company gateway, offline half (review r6 §8 G1-G3): a local HTTP stub plays the gateway. Every case of the error
 * matrix, the field mapping record, the cost columns, the sentinels, and zero upstream requests whenever the route is
 * not complete. Nothing here reaches a real gateway or provider.
 */

// ---------------------------------------------------------------------------------------------------------------
// Stub gateway

interface Step { status?: number; body?: unknown; raw?: string; headers?: Record<string, string>; delayMs?: number; cut?: boolean; redirect?: string }
let server: Server, origin: string, other: Server, otherOrigin: string;
const queue: Step[] = [], seen: Array<{ path: string; auth: string; body: string }> = [];
let otherHits = 0;

function reply(step: Step, res: ServerResponse) {
  if (step.redirect) { res.writeHead(302, { location: step.redirect }); res.end(); return; }
  const text = step.raw ?? JSON.stringify(step.body);
  if (step.cut) { res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(text.length + 500) }); res.write(text.slice(0, 30)); setTimeout(() => res.socket?.destroy(), 20); return; }
  res.writeHead(step.status ?? 200, { 'content-type': 'application/json', ...step.headers });
  res.end(text);
}

before(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      seen.push({ path: req.url ?? '', auth: String(req.headers.authorization), body });
      const step = queue.shift() ?? { status: 500, body: { error: 'no scripted step' } };
      if (step.delayMs) setTimeout(() => reply(step, res), step.delayMs); else reply(step, res);
    });
  });
  other = createServer((_req, res) => { otherHits++; res.end('{}'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>(r => other.listen(0, '127.0.0.1', () => r()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  otherOrigin = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
});
after(() => { server.closeAllConnections(); server.close(); other.close(); });

const OFF_PEAK = new Date('2027-01-04T12:00:00Z'); // Monday, outside 01-04 and 06-10 UTC
const created = (d: Date) => Math.floor(d.getTime() / 1000);
const USAGE = { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90, prompt_tokens_details: { cached_tokens: 10 } };
const chat = (message: Record<string, unknown>, extra: Record<string, unknown> = {}, finish = 'stop') => ({ id: `resp-${Math.random().toString(36).slice(2)}`, object: 'chat.completion', created: created(OFF_PEAK), model: 'deepseek-flash', choices: [{ index: 0, message: { role: 'assistant', content: '', ...message }, finish_reason: finish }], usage: USAGE, ...extra });
const toolCall = (id: string, name = 'done', args = '{"status":"completed"}') => ({ id, type: 'function', function: { name, arguments: args } });

const SPEND_LEDGER = join(mkdtempSync(join(tmpdir(), 'wm-abl-gw-spend-')), 'ledger');
function gatewayConfig(patch: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    schema: 'wm-gateway-config/1', kind: 'company-deepseek-chat', route_id: 'stub-route', endpoint_ref: 'WM_TEST_GW_URL', credential_ref: 'WM_TEST_GW_KEY',
    billing_scope_ref: 'scope-test', model: 'deepseek-flash', allowed_reported_models: ['deepseek-flash'], allowed_paths: ['/chat/completions'],
    mapping_version: GATEWAY_MAPPING_V1.version, mapping_sha: mappingSha(GATEWAY_MAPPING_V1), thinking: 'disabled', timeout_ms: 1000, stream: false,
    transport: 'loopback-stub', id_headers: ['x-request-id'], fixed_reference: { currency: 'USD', input_cache_hit: 0.003, input_plain: 0.15, output: 0.6 },
    // Review r8 §4.1: the reservation must cover the worst-case quote of a request (the old 100,000 did not cover the
    // probe's fixed prefix); max_tokens is always sent; with thinking the route states its billable output ceiling.
    spend_cap: { reference_nano: '1000000000', reserve_per_request_nano: '5000000' }, authorization: { by: 'offline-test', at: '2026-12-20', scope: 'local stub only' },
    request_bound: { max_output_tokens: 64, billable_output_tokens: 256, overhead_tokens_base: 256, overhead_tokens_per_item: 16, worst_rates: { currency: 'USD', input: 0.3, output: 1.2 } }, stop_on_unknown_cost: false,
    spend_ledger: SPEND_LEDGER, // review r7 §5 row 2: the route's spend ledger, outside the repository
    ...patch
  };
}
const env = (patch: Record<string, string | undefined> = {}) => ({ WM_TEST_GW_URL: `${origin}/v1`, WM_TEST_GW_KEY: 'SENTINEL-KEY-7f3', ...patch }) as NodeJS.ProcessEnv;
const request = (patch: Partial<ModelRequest> = {}): ModelRequest => ({ system: 'sys', transcript: [{ role: 'user', content: 'SENTINEL-PROMPT task text' }], tools: [{ name: 'done', description: 'finish', parameters: { type: 'object' } }], sampling: {}, ...patch });

const pricesPath = join(repoRoot, 'benchmarks', 'ablation', 'prices', '2026-12-20.json');
function setup(options: { config?: Partial<GatewayConfig>; env?: Record<string, string | undefined>; table?: PriceTable; now?: Date; guard?: SpendGuard; mapping?: UsageMapping } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-gw-')), audit: GatewayAuditRecord[] = [];
  const config = gatewayConfig(options.config);
  const provider = new GatewayProvider(config, { env: env(options.env), guard: options.guard ?? new SpendGuard(BigInt(config.spend_cap.reference_nano), BigInt(config.spend_cap.reserve_per_request_nano), config.fixed_reference), audit: r => audit.push(r), mapping: options.mapping });
  const ledger = new ShardLedger(dir);
  const meter = new ProviderMeter(ledger, { table: options.table ?? loadPriceTable(pricesPath).table }, () => options.now ?? OFF_PEAK);
  const ctx = { attempt_id: 'att-1', cell: 'cell-1', turn: 1 };
  const completed = () => readRows<RequestRow>(ledgerPath(dir, 'requests')).rows.filter((r): r is CompletedRow => r.phase === 'completed');
  return { dir, audit, provider, meter, ctx, completed, ledger };
}
const send = (s: ReturnType<typeof setup>, req = request(), retry = 0) => s.meter.send(s.provider, req, { ...s.ctx, retry, parent: null });

// ---------------------------------------------------------------------------------------------------------------

test('normal multi-turn: tool_call -> same-id tool result -> done; usage priced at the official off-peak rate, 15,330 nano-USD', async () => {
  const s = setup();
  queue.push({ body: chat({ tool_calls: [toolCall('call_1', 'snapshot', '{}')] }, {}, 'tool_calls'), headers: { 'x-request-id': 'gw-1' } });
  const first = await send(s);
  assert.deepEqual(first.reply.toolCalls.map(c => c.id), ['call_1']);
  queue.push({ body: chat({ tool_calls: [toolCall('call_2')] }, {}, 'tool_calls'), headers: { 'x-request-id': 'gw-2' } });
  await send(s, request({ transcript: [{ role: 'user', content: 'SENTINEL-PROMPT' }, { role: 'assistant', text: '', toolCalls: first.reply.toolCalls }, { role: 'tool', callId: 'call_1', name: 'snapshot', content: 'tree' }] }));
  const sent = JSON.parse(seen.at(-1)!.body);
  assert.equal(seen.at(-1)!.path, '/v1/chat/completions');
  assert.equal(sent.messages.at(-1).tool_call_id, 'call_1');
  assert.equal(sent.messages.at(-2).tool_calls[0].id, 'call_1');
  assert.deepEqual(sent.thinking, { type: 'disabled' }, 'thinking is always explicit');
  assert.equal(sent.stream, false);
  const rows = s.completed();
  assert.deepEqual(rows.map(r => [r.cost_status, r.cost_nano, r.currency]), [['priced', '15330', 'USD'], ['priced', '15330', 'USD']], '10×3 + 90×150 + 3×600 nano');
  assert.equal(s.audit.length, 2);
  assert.equal(s.audit[0].ids.gateway_request, 'gw-1');
  assert.equal(s.audit[0].body_sha256, rows[0].response_sha256, 'the field record joins the ledger row by the body digest');
  const prov = Object.fromEntries(s.audit[0].fields.filter(f => f.official_path).map(f => [f.official_path, f.provenance]));
  assert.deepEqual(prov, { prompt_tokens: 'passthrough', prompt_cache_hit_tokens: 'passthrough', prompt_cache_miss_tokens: 'passthrough', 'prompt_tokens_details.cached_tokens': 'passthrough', completion_tokens: 'passthrough', 'completion_tokens_details.reasoning_tokens': 'missing', total_tokens: 'passthrough' });
});

test('thinking enabled: reasoning_content goes back on the next turn from memory, never into the ledger', async () => {
  const s = setup({ config: { thinking: 'enabled' } });
  queue.push({ body: chat({ reasoning_content: 'SENTINEL-THINK chain', tool_calls: [toolCall('c1', 'read', '{}')] }, {}, 'tool_calls') });
  const r = await send(s);
  assert.deepEqual(r.reply.providerState, { reasoning_content: 'SENTINEL-THINK chain' });
  queue.push({ body: chat({ content: 'ok' }) });
  await send(s, request({ transcript: [{ role: 'user', content: 'x' }, { role: 'assistant', text: '', toolCalls: r.reply.toolCalls, providerState: r.reply.providerState }, { role: 'tool', callId: 'c1', name: 'read', content: 'page' }] }));
  const sent = JSON.parse(seen.at(-1)!.body);
  assert.deepEqual(sent.thinking, { type: 'enabled' });
  assert.equal(sent.messages[2].reasoning_content, 'SENTINEL-THINK chain');
  assert.ok(!readFileSync(ledgerPath(s.dir, 'requests'), 'utf8').includes('SENTINEL-THINK'));
});

test('tool-call rules: several calls pass to the protocol; missing id, duplicate id, wrong type, broken arguments dispatch nothing', async () => {
  const s = setup();
  queue.push({ body: chat({ tool_calls: [toolCall('a'), toolCall('b')] }, {}, 'tool_calls') });
  assert.equal((await send(s)).reply.toolCalls.length, 2, 'the agent loop refuses a reply with two calls (protocol turns)');
  const bad: Array<[unknown, RegExp]> = [
    [[{ type: 'function', function: { name: 'done', arguments: '{}' } }], /no id/],
    [[toolCall('x'), toolCall('x')], /duplicated id/],
    [[{ ...toolCall('y'), type: 'code' }], /type is not function/],
    [[toolCall('z', 'done', '{"status":')], /not complete JSON/]
  ];
  for (const [calls, why] of bad) {
    queue.push({ body: chat({ tool_calls: calls }, {}, 'tool_calls') });
    await assert.rejects(send(s), (err: Error & { retryable?: boolean }) => why.test(err.message) && err.retryable === false);
  }
  const rows = s.completed().slice(1);
  assert.ok(rows.every(r => r.outcome === 'decode' && r.tool_calls === 0 && r.cost_status === 'priced'), 'billed usage kept, nothing dispatched');
  // A length-cut reply's calls are dropped, not run.
  queue.push({ body: chat({ tool_calls: [toolCall('k')] }, {}, 'length') });
  const cut = await send(s);
  assert.equal(cut.reply.toolCalls.length, 0);
  assert.equal(s.completed().at(-1)!.dropped_tool_calls, 1);
});

test('usage matrix: missing, alias contradiction, total only, legal zero, wrong type, unrecognised extension, cached-only', async () => {
  const s = setup();
  const cases: Array<[Record<string, unknown> | undefined, string]> = [
    [undefined, 'usage_missing'],
    [{ ...USAGE, prompt_tokens_details: { cached_tokens: 5 } }, 'usage_invalid'],
    [{ total_tokens: 103 }, 'usage_incomplete'],
    [{ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 0 }, 'priced'],
    [{ ...USAGE, prompt_tokens: '100' }, 'usage_invalid'],
    [{ ...USAGE, x_gateway_cost: 0.12 }, 'priced'],
    [{ prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_tokens_details: { cached_tokens: 10 } }, 'usage_incomplete']
  ];
  for (const [usage] of cases) { const body = chat({ content: 'x' }); if (usage === undefined) delete (body as Record<string, unknown>).usage; else body.usage = usage as typeof USAGE; queue.push({ body }); await send(s); }
  assert.deepEqual(s.completed().map(r => r.cost_status), cases.map(c => c[1]));
  assert.equal(s.completed()[3].cost_nano, '0', 'a legal zero is priced 0, not missing');
  const ext = s.audit[5].fields.find(f => f.provenance === 'unrecognised')!;
  assert.deepEqual([ext.gateway_path, ext.type, ext.value_or_null], ['usage.x_gateway_cost', 'number', null], 'name and type only');
  assert.match(s.audit[6].fields.find(f => f.official_path === 'prompt_tokens_details.cached_tokens')!.derivation!, /not derived until the route semantics are proven/);
  // With a mapping version that declares the semantics proven, the split is derived and priced (the route must name that mapping).
  const v2: UsageMapping = { ...GATEWAY_MAPPING_V1, version: 'gateway-usage-map/2-test', derive_miss_from_cached: true };
  const d = normalizeUsage({ usage: { prompt_tokens: 100, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 10 } } }, v2);
  assert.deepEqual(d.fields.filter(f => f.provenance === 'derived').map(f => [f.official_path, f.value_or_null]), [['prompt_cache_hit_tokens', 10], ['prompt_cache_miss_tokens', 90]]);
  assert.throws(() => setup({ mapping: v2 }), /mapping drift/);
});

test('error matrix: 429 and 503 keep billed usage, 200 without message, truncated JSON, a cut connection, a timeout', async () => {
  const s = setup();
  const failing: Array<[Step, string, boolean]> = [
    [{ status: 429, body: { error: { message: 'SENTINEL-ERR rate' }, usage: USAGE, model: 'deepseek-flash' } }, 'http', true],
    [{ status: 503, body: { error: { message: 'SENTINEL-ERR busy' }, usage: USAGE, model: 'deepseek-flash' } }, 'http', true],
    [{ body: { id: 'r', model: 'deepseek-flash', choices: [{}], usage: USAGE } }, 'decode', true],
    [{ raw: '{"id":"r","choices":[{"message":{"content":"SENTINEL-REPLY' }, 'stream_cut', true],
    [{ cut: true, raw: JSON.stringify(chat({ content: 'SENTINEL-REPLY' })) }, 'stream_cut', true],
    [{ delayMs: 1500, body: chat({ content: 'late' }) }, 'timeout', true]
  ];
  for (const [step, kind, retryable] of failing) {
    queue.push(step);
    await assert.rejects(send(s), (err: Error & { kind?: string; retryable?: boolean }) => err.kind === kind && err.retryable === retryable);
  }
  assert.deepEqual(s.completed().map(r => [r.outcome, r.cost_status]), [['http', 'priced'], ['http', 'priced'], ['decode', 'priced'], ['stream_cut', 'usage_missing'], ['stream_cut', 'usage_missing'], ['timeout', 'usage_missing']]);
});

test('retries: a new request id per physical retry with the parent chain; failure cost kept; a cancel during backoff sends nothing more', async () => {
  const s = setup();
  queue.push({ status: 503, body: { error: 'busy', usage: USAGE, model: 'deepseek-flash' } }, { body: chat({ content: 'ok' }) });
  const before = seen.length;
  const r = await s.meter.sendWithRetry(s.provider, request(), s.ctx, { maxRetries: 2, backoffMs: [10] });
  assert.equal(r.requests, 2);
  assert.equal(seen.length - before, 2);
  const sentRows = readRows<RequestRow>(ledgerPath(s.dir, 'requests')).rows.filter(x => x.phase === 'sent') as Array<RequestRow & { parent_request_id: string | null; request_id: string }>;
  assert.equal(sentRows[1].parent_request_id, sentRows[0].request_id);
  assert.deepEqual(s.completed().map(x => x.cost_status), ['priced', 'priced'], 'the failed attempt keeps its billed usage');
  const cancel = new AbortController();
  queue.push({ status: 429, body: { error: 'slow down' } });
  const n = seen.length;
  setTimeout(() => cancel.abort(), 30);
  await assert.rejects(s.meter.sendWithRetry(s.provider, request(), s.ctx, { maxRetries: 3, backoffMs: [1000] }, cancel.signal));
  assert.equal(seen.length - n, 1, 'no resend after the cancel');
  // An expired clock: pre-registered, not sent.
  const m = seen.length;
  await assert.rejects(s.meter.send(s.provider, request(), { ...s.ctx, retry: 0, parent: null }, { signal: new AbortController().signal, expired: () => true }));
  assert.equal(seen.length, m);
  assert.equal(s.completed().at(-1)!.outcome, 'not_sent');
});

test('time of day: a weekday peak request is unresolved without a holiday calendar, and double with one (SYNTHETIC calendar)', async () => {
  const peak = new Date('2027-01-04T07:00:00Z');
  const plain = setup({ now: peak });
  queue.push({ body: { ...chat({ content: 'x' }), created: created(peak) } });
  await send(plain);
  assert.equal(plain.completed()[0].cost_status, 'price_unresolved', 'the real table has no calendar: peak is never guessed');
  const table = structuredClone(loadPriceTable(pricesPath).table);
  table.models['deepseek-flash'].time_window!.calendars = { cn_public_holidays: { years_covered: [2027], dates: [] } }; // SYNTHETIC: test only
  const cal = setup({ now: peak, table });
  queue.push({ body: { ...chat({ content: 'x' }), created: created(peak) } });
  await send(cal);
  assert.deepEqual([cal.completed()[0].cost_status, cal.completed()[0].cost_nano], ['priced', '30660'], 'peak doubles 15,330');
});

test('wrong reported model and duplicated response ids: drift recorded, never priced first come first served; shard order does not matter', async () => {
  const drifted = setup();
  queue.push({ body: { ...chat({ content: 'x' }), model: 'deepseek-v9' } });
  // Review r8 §4.1: a drifted reply is recorded (usage, price state, field record) and refused; the route halts, so
  // the duplicated-id part below runs on a fresh route (tests/ablation_r8_gateway.test.ts checks the halt itself).
  await assert.rejects(send(drifted), /reported model deepseek-v9/);
  assert.equal(drifted.completed()[0].cost_status, 'price_unresolved');
  assert.equal(drifted.audit[0].model_drift, true);
  const s = setup();
  const dup = { ...chat({ content: 'x' }), id: 'same-id' };
  queue.push({ body: dup }, { body: dup });
  await send(s); await send(s);
  const rows = readRows<RequestRow>(ledgerPath(s.dir, 'requests')).rows;
  const one = billingFacts([{ shard: 'w0', rows }], loadPriceTable(pricesPath).table);
  assert.equal(one.events.filter(e => e.event.endsWith('same-id')).length, 1, 'same id, same fields, one attempt: one billing event');
  const moved = rows.map(r => (r.request_id === (rows.filter(x => x.phase === 'sent').at(-1) as { request_id: string }).request_id ? { ...r, attempt_id: 'att-2', cell: 'cell-2' } : r));
  const split = billingFacts([{ shard: 'w0', rows: moved }], loadPriceTable(pricesPath).table);
  assert.equal(split.events.find(e => e.event.endsWith('same-id'))!.state, 'attribution_pending');
  // Shards hold whole requests; their order and names do not change any event, state or cost.
  const firstId = (moved.find(x => x.phase === 'sent') as { request_id: string }).request_id;
  const a = moved.filter(x => x.request_id === firstId), b = moved.filter(x => x.request_id !== firstId);
  const key = (f: ReturnType<typeof billingFacts>) => f.events.map(e => [e.event, e.state, String(e.cost)]).sort();
  assert.deepEqual(key(billingFacts([{ shard: 'w1', rows: b }, { shard: 'w0', rows: a }], loadPriceTable(pricesPath).table)), key(split));
  assert.deepEqual(key(billingFacts([{ shard: 'w0', rows: a }, { shard: 'w1', rows: b }], loadPriceTable(pricesPath).table)), key(split));
});

test('zero upstream requests: no config, config in the repo, unknown key, no credential, official host, redirect, no authorization, spend cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-gwcfg-'));
  assert.throws(() => loadGatewayConfig({ config_env: 'WM_GW_CONFIG_UNSET' }, repoRoot, {}), /no gateway configuration.*no fallback/);
  assert.throws(() => loadGatewayConfig({ config_file: join(repoRoot, 'package.json') }, repoRoot), /outside the repository/);
  const file = join(dir, 'gw.json');
  writeFileSync(file, JSON.stringify({ ...gatewayConfig(), base_url: 'https://x' }));
  assert.throws(() => loadGatewayConfig({ config_file: file }, repoRoot), /unknown key base_url/);
  assert.deepEqual(gatewayConfigProblems({ ...gatewayConfig(), thinking: undefined }).filter(p => /thinking/.test(p)).length, 1);
  assert.throws(() => resolveEndpoint(gatewayConfig({ transport: 'https' }), '/chat/completions', { WM_TEST_GW_URL: 'https://api.deepseek.com/v1' }), /official provider API/);
  assert.throws(() => resolveEndpoint(gatewayConfig(), '/chat/completions', { WM_TEST_GW_URL: `${origin}/v1?token=x` }), /query/);
  assert.throws(() => resolveEndpoint(gatewayConfig(), '/embeddings', env()), /not allowed/);
  assert.throws(() => resolveEndpoint(gatewayConfig({ transport: 'https' }), '/chat/completions', env()), /must be https/);

  let fetches = 0;
  const counting = ((...args: Parameters<typeof fetch>) => { fetches++; return fetch(...args); }) as typeof fetch;
  // Review r8 §4.1: a 1-nano reservation no longer lets a request out (its quote is larger); 10^6 covers it.
  const make = (config: Partial<GatewayConfig>, e: Record<string, string | undefined> = {}) => new GatewayProvider(gatewayConfig(config), { env: env(e), fetchImpl: counting, guard: new SpendGuard(10n ** 9n, 10n ** 6n, gatewayConfig().fixed_reference) });
  const tries: Array<[GatewayProvider, RegExp]> = [
    [make({}, { WM_TEST_GW_KEY: undefined }), /WM_TEST_GW_KEY is not set/],
    [make({}, { WM_TEST_GW_URL: undefined }), /WM_TEST_GW_URL is not set.*no fallback/],
    [make({ transport: 'https' }, { WM_TEST_GW_URL: 'https://api.deepseek.com' }), /official provider API/],
    [make({ authorization: null }), /no authorization record/]
  ];
  for (const [p, why] of tries) await assert.rejects(p.send(p.encode(request()), new AbortController().signal), why);
  assert.equal(fetches, 0, 'none of them reached fetch');
  queue.push({ redirect: `${otherOrigin}/v1/chat/completions` });
  const redirected = make({});
  await assert.rejects(redirected.send(redirected.encode(request()), new AbortController().signal), /redirects are not followed/);
  assert.equal(otherHits, 0, 'the redirect target received nothing');
  // Spend cap in the fixed reference. Review r8 §4.1: the old example (cap 20,000, reservation 10,000) let a 15,330
  // request out on a reservation that did not cover it; now the reservation covers the request's worst-case quote
  // (10^6 here) and the cap is the reservation + 10,000: one request (settled at 15,330), then 15,330 + 10^6 > cap.
  const s = setup({ guard: new SpendGuard(1_010_000n, 1_000_000n, gatewayConfig().fixed_reference) });
  queue.push({ body: chat({ content: 'x' }) });
  await send(s);
  const n = seen.length;
  await assert.rejects(send(s), /spend cap reached/);
  assert.equal(seen.length, n, 'the over-cap request never left');
});

test('the run refuses before the first request: gateway config missing, stub route, unknown provider kind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-gwrun-'));
  writePlan(join(dir, 'run'), { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['flash'], seed: 'gw' });
  // Review r7 §5 row 2: no audit_file any more; the field record is a shard log of the run.
  const config = { executor: 'browser', adapter: 'fixture', prices: pricesPath, providers: { flash: { kind: 'gateway', model: 'deepseek-flash', config_env: 'WM_GW_CONFIG_UNSET_FOR_TEST' } } };
  delete process.env.WM_GW_CONFIG_UNSET_FOR_TEST;
  const n = seen.length;
  await assert.rejects(runWorker(join(dir, 'run'), validateRunConfig(config), { worker: 0, workers: 1 }), /Refusing to start \(nothing was sent\).*no gateway configuration/);
  const stubFile = join(dir, 'stub.json');
  writeFileSync(stubFile, JSON.stringify(gatewayConfig()));
  const withStub = validateRunConfig({ ...config, providers: { flash: { ...config.providers.flash, config_env: undefined, config_file: stubFile } } });
  assert.throws(() => preflight(withStub, { schema: 'wm-ablation-plan/1', config: { study: 's', release: 'r', benchmark: 'b', tasks: [{ id: 't' }], arms: ['L0'], reps: 1, models: ['flash'], seed: 'x' }, count: 1, cells_sha256: '' }, loadPriceTable(pricesPath).table), /offline tests only/);
  assert.throws(() => validateRunConfig({ ...config, providers: { flash: { kind: 'deepseek-direct', model: 'deepseek-flash' } } }), /kind must be one of/);
  assert.throws(() => validateRunConfig({ ...config, providers: { flash: { kind: 'gateway', model: 'deepseek-flash' } } }), /exactly one of config_env and config_file/);
  assert.throws(() => validateRunConfig({ ...config, providers: { flash: { ...config.providers.flash, audit_file: join(dir, 'a.jsonl') } } }), /unknown key "audit_file"/, 'the field record is no longer a file beside the run');
  assert.equal(seen.length, n, 'no request reached the stub');
});

test('sentinels: prompt, reply, reasoning, error body and credential never appear in the ledger, the field record or an error', async () => {
  const s = setup({ config: { thinking: 'enabled' } });
  const errors: string[] = [];
  queue.push({ body: chat({ content: 'SENTINEL-REPLY', reasoning_content: 'SENTINEL-THINK' }) }, { status: 500, body: { error: { message: 'SENTINEL-ERR' } } }, { raw: '{"choices":[{"message":{"content":"SENTINEL-REPLY' });
  for (let i = 0; i < 3; i++) await send(s).catch((e: Error) => errors.push(e.message));
  writeFileSync(join(s.dir, 'usage_map.jsonl'), s.audit.map(a => JSON.stringify(a)).join('\n'));
  const files = (d: string): string[] => readdirSync(d).flatMap(n => statSync(join(d, n)).isDirectory() ? files(join(d, n)) : [join(d, n)]);
  const text = files(s.dir).map(f => readFileSync(f, 'utf8')).join('\n') + errors.join('\n');
  for (const sentinel of ['SENTINEL-PROMPT', 'SENTINEL-REPLY', 'SENTINEL-THINK', 'SENTINEL-ERR', 'SENTINEL-KEY']) assert.ok(!text.includes(sentinel), `${sentinel} leaked`);
  assert.equal(seen.at(-1)!.auth, 'Bearer SENTINEL-KEY-7f3', 'the credential goes out in the Authorization header only');
});

test('cost columns: raw usage, fixed reference, time-of-day reference and company settlement kept apart; settlement empty unless closed', async () => {
  const s = setup();
  queue.push({ body: chat({ content: 'a' }), headers: { 'x-request-id': 'gw-a' } }, { body: chat({ content: 'b' }), headers: { 'x-request-id': 'gw-b' } }, { body: { ...chat({ content: 'c' }), usage: { total_tokens: 1 } }, headers: { 'x-request-id': 'gw-c' } });
  for (let i = 0; i < 3; i++) await send(s);
  const byDigest = new Map(s.audit.map(a => [a.body_sha256, a.ids.gateway_request]));
  const rows: GatewayLedgerRow[] = s.completed().map(r => ({ request_id: r.request_id, outcome: r.outcome, usage: r.usage, usage_bad: r.usage_bad, cost_status: r.cost_status, cost_nano: r.cost_nano, currency: r.currency, gateway_request_id: byDigest.get(r.response_sha256!) ?? null }));
  const fixed = gatewayConfig().fixed_reference;
  const open = reconcile(rows, null, fixed, 'scope-test');
  assert.deepEqual(open.totals.fixed_reference, { currency: 'USD', nano: '30660', covered: 2, missing: 1 });
  assert.deepEqual(open.totals.time_of_day, { currency: 'USD', nano: '30660', covered: 2, missing: 1 });
  assert.equal(open.totals.settlement.by_currency, null);
  assert.match(open.totals.settlement.reasons[0], /no settlement evidence/);
  const events = ['gw-a', 'gw-b', 'gw-c'].map((id, i) => ({ billing_scope_ref: 'scope-test', event_key: `bill-${i}`, gateway_request_id: id, currency: 'USD', amount_nano: '16000', status: 'settled' as const, voucher_ref: `v-${i}` }));
  const closed = reconcile(rows, events, fixed, 'scope-test');
  assert.deepEqual(closed.totals.settlement.by_currency, { USD: '48000' });
  assert.equal(closed.totals.settlement.difference_to_fixed_nano, null, 'one request has no valid usage: no difference claimed');
  const missingOne = reconcile(rows, events.slice(0, 2), fixed, 'scope-test');
  assert.equal(missingOne.totals.settlement.by_currency, null);
  assert.match(missingOne.totals.settlement.reasons.join(), /0 billing events/);
  const cny = reconcile(rows.slice(0, 2), events.slice(0, 2).map(e => ({ ...e, currency: 'CNY' })), fixed, 'scope-test');
  assert.deepEqual([cny.totals.settlement.by_currency, cny.totals.settlement.difference_to_fixed_nano], [{ CNY: '32000' }, null]);
  const two = reconcile(rows.slice(0, 2), events.slice(0, 2), fixed, 'scope-test');
  assert.equal(two.totals.settlement.difference_to_fixed_nano, String(32000 - 30660));
  const pending = reconcile(rows.slice(0, 2), [events[0], { ...events[1], status: 'pending' as const }], fixed, 'scope-test');
  assert.equal(pending.totals.settlement.by_currency, null);
});

test('field probe (stub): fixed prefix twice into its own directory, field record per reply, no task cell', async () => {
  const out = mkdtempSync(join(tmpdir(), 'wm-abl-gwprobe-'));
  queue.push({ body: chat({ content: 'ok' }) }, { body: { ...chat({ content: 'ok' }), usage: { ...USAGE, prompt_cache_hit_tokens: 90, prompt_cache_miss_tokens: 10, prompt_tokens_details: { cached_tokens: 90 } } } });
  const summary = await probeGateway(gatewayConfig(), out, { env: env(), now: () => OFF_PEAK });
  assert.deepEqual(summary.results.map(r => r.outcome), ['ok', 'ok']);
  assert.equal(summary.fields.length, 2);
  assert.ok(summary.fields[1].fields.includes('prompt_cache_hit_tokens <- usage.prompt_cache_hit_tokens : passthrough/valid priceable'));
  const sent = JSON.parse(seen.at(-1)!.body);
  assert.equal(sent.tools.length, 0, 'no tool is offered or executed');
  assert.equal(readRows<RequestRow>(join(out, 'probe', 'requests.jsonl')).rows.filter(r => r.phase === 'completed').length, 2);
});
