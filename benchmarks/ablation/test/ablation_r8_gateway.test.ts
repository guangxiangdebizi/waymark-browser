import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { describeProviders, gatewayRoutes, loadRunConfig, repoRoot, validateRunConfig } from '../config.js';
import { quoteRequest } from '../gateway/bound.js';
import { authorizationSha, gatewayConfigProblems, routeSeal, type GatewayConfig } from '../gateway/config.js';
import { GATEWAY_MAPPING_V1, mappingSha, normalizeGateway } from '../gateway/normalize.js';
import { probeExitCode, probeGateway } from '../gateway/probe.js';
import { reconcile, type BillingEvent, type GatewayLedgerRow } from '../gateway/reconcile.js';
import { ledgerPath, readRows, shardDir, ShardLedger } from '../ledger.js';
import { ProviderMeter, type CompletedRow, type RequestRow, type SentRow } from '../meter.js';
import { writePlan } from '../plan.js';
import { loadPriceTable } from '../prices.js';
import { decodeChatBody } from '../providers/openaiChat.js';
import { GatewayProvider, guardFor, SpendGuard, type GatewayAuditRecord } from '../providers/gateway.js';
import type { ModelRequest } from '../providers/types.js';
import { main } from '../run.js';
import { runWorker } from '../session.js';
import { sha256 } from '../canonical.js';
import { VerifierClient } from '../verifier/client.js';

/**
 * Review r8 §4.1 and §5 row 2 (预留上界、结算双向唯一、封存路由、模型/路由停机、凭据分离、自动中止), against local stubs
 * only: nothing here reaches a real gateway or a paid model. Each test names the measured case of the review; the
 * commit message says which were red on 89b20f1.
 */

let server: Server, origin = '', hits = 0;
const queue: Array<{ status?: number; body: unknown; headers?: Record<string, string> }> = [];
before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits++;
      const step = queue.shift() ?? { status: 500, body: { error: 'no scripted step' } };
      res.writeHead(step.status ?? 200, { 'content-type': 'application/json', ...step.headers });
      res.end(JSON.stringify(step.body));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const OFF_PEAK = new Date('2027-01-04T12:00:00Z');
const USAGE = { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90 };
const chat = (patch: Record<string, unknown> = {}, message: Record<string, unknown> = { role: 'assistant', content: 'ok' }, finish = 'stop') =>
  ({ id: `resp-${Math.random().toString(36).slice(2)}`, object: 'chat.completion', created: Math.floor(OFF_PEAK.getTime() / 1000), model: 'deepseek-flash', choices: [{ index: 0, message, finish_reason: finish }], usage: USAGE, ...patch });
const request = (patch: Partial<ModelRequest> = {}): ModelRequest => ({ system: 's', transcript: [{ role: 'user', content: 'x' }], tools: [], sampling: {}, ...patch });
const prices = loadPriceTable(join(repoRoot, 'benchmarks', 'ablation', 'prices', '2026-12-20.json')).table;

function gatewayConfig(spendLedger: string, patch: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    schema: 'wm-gateway-config/1', kind: 'company-deepseek-chat', route_id: 'stub-route', endpoint_ref: 'WM_TEST_GW_URL', credential_ref: 'WM_TEST_GW_KEY', billing_scope_ref: 'scope-test',
    model: 'deepseek-flash', allowed_reported_models: ['deepseek-flash'], allowed_paths: ['/chat/completions'], mapping_version: GATEWAY_MAPPING_V1.version, mapping_sha: mappingSha(GATEWAY_MAPPING_V1),
    thinking: 'disabled', timeout_ms: 2000, stream: false, transport: 'loopback-stub', id_headers: ['x-request-id'], fixed_reference: { currency: 'USD', input_cache_hit: 0.003, input_plain: 0.15, output: 0.6 },
    spend_cap: { reference_nano: '100000000', reserve_per_request_nano: '1000000' },
    request_bound: { max_output_tokens: 64, billable_output_tokens: null, overhead_tokens_base: 256, overhead_tokens_per_item: 16, worst_rates: { currency: 'USD', input: 0.3, output: 1.2 } },
    stop_on_unknown_cost: false, spend_ledger: spendLedger, authorization: { by: 'offline-test', at: '2026-12-20', scope: 'local stub only' }, ...patch
  } as GatewayConfig;
}
const env = () => ({ WM_TEST_GW_URL: `${origin}/v1`, WM_TEST_GW_KEY: 'k' }) as NodeJS.ProcessEnv;

function setup(patch: Partial<GatewayConfig> = {}, guard?: (c: GatewayConfig) => SpendGuard) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r8-gw-')), audit: GatewayAuditRecord[] = [];
  const config = gatewayConfig(join(dir, 'spend'), patch);
  const provider = new GatewayProvider(config, { env: env(), audit: r => audit.push(r), ...(guard ? { guard: guard(config) } : {}) });
  const meter = new ProviderMeter(new ShardLedger(dir), { table: prices }, () => OFF_PEAK);
  const send = (req = request(), turn = 1) => meter.send(provider, req, { attempt_id: 'att', cell: 'cell', turn, retry: 0, parent: null });
  const rows = () => readRows<RequestRow>(ledgerPath(dir, 'requests')).rows;
  const completed = () => rows().filter((r): r is CompletedRow => r.phase === 'completed');
  const spend = (): Array<Record<string, unknown> & { name: string }> => readdirSync(join(dir, 'spend')).sort().map(name => ({ name, ...JSON.parse(readFileSync(join(dir, 'spend', name), 'utf8')) as Record<string, unknown> }));
  return { dir, config, provider, audit, send, rows, completed, spend };
}

// ---------------------------------------------------------------------------------------------------------------
// §4.1 bullet 2: a reservation is an upper bound of one request, proven before it is sent

test('review r8 §4.1: a request whose worst-case quote exceeds the reservation is not sent (the old example: reservation 10,000, a 15,330 reply)', async () => {
  const s = setup({}, c => new SpendGuard(20_000n, 10_000n, c.fixed_reference, join(mkdtempSync(join(tmpdir(), 'wm-abl-r8-cap-')), 'spend')));
  queue.push({ body: chat() });
  const before = hits;
  await assert.rejects(s.send(), /worst-case quote \d+ exceeds the reservation 10000/);
  assert.equal(hits - before, 0, '89b20f1 sent it and settled 15,330 on a 10,000 reservation');
  queue.length = 0;
  // By hand: the body carries max_tokens 64 and two messages, no tool: input bound = bytes + 256 + 16 × 2; quote =
  // input bound × 300 nano (0.3 USD per 1M, the worst input rate) + 64 × 1,200 nano.
  const body = s.provider.encode(request()).body, bytes = Buffer.byteLength(body);
  assert.equal(JSON.parse(body).max_tokens, 64, 'every request carries max_tokens');
  const q = quoteRequest(s.config, body);
  assert.deepEqual([q.input_bound, q.output_bound, q.quote_nano], [bytes + 256 + 32, 64, BigInt(bytes + 256 + 32) * 300n + 64n * 1200n]);
  assert.ok(q.quote_nano > 10_000n);
});

test('review r8 §4.1: the reservation names its request, route, scope, authorization digest, price basis and quote; a settlement names the same request', async () => {
  const s = setup();
  queue.push({ body: chat(), headers: { 'x-request-id': 'gw-1' } });
  await s.send();
  const sent = s.rows().find((r): r is SentRow => r.phase === 'sent')!;
  const [res, set] = s.spend();
  assert.deepEqual([res.name, set.name], ['res-000000001.json', 'set-000000001.json']);
  const q = quoteRequest(s.config, s.provider.encode(request()).body);
  assert.deepEqual([res.request_id, res.route_id, res.billing_scope_ref, res.authorization_sha256, res.route_seal_sha256, res.quote_nano, res.input_bound, res.output_bound],
    [sent.request_id, 'stub-route', 'scope-test', authorizationSha(s.config), routeSeal(s.config).sha256, q.quote_nano.toString(), q.input_bound, 64]);
  assert.deepEqual([set.request_id, set.cost_nano, set.billing_event_id, set.violations], [sent.request_id, '15330', 'gw-1', []], '10×3 + 90×150 + 3×600 at the fixed reference');
  assert.equal(s.audit[0].request_id, sent.request_id, 'the usage-map row carries the local request id, not only the body digest');
  // No max_tokens, or more than the route allows: not sent. Thinking without a stated billable ceiling: refused config.
  const n = hits;
  const wire = s.provider.encode(request());
  const noMax = JSON.parse(wire.body); delete noMax.max_tokens;
  await assert.rejects(s.provider.send({ ...wire, body: JSON.stringify(noMax) }, new AbortController().signal), /no max_tokens/);
  await assert.rejects(s.provider.send({ ...wire, body: JSON.stringify({ ...noMax, max_tokens: 65 }) }, new AbortController().signal), /exceeds the route's max_output_tokens/);
  assert.equal(hits, n);
  assert.equal(JSON.parse(s.provider.encode(request({ sampling: { maxOutputTokens: 9999 } })).body).max_tokens, 64, 'sampling may lower max_tokens, never raise it');
  assert.ok(gatewayConfigProblems({ ...s.config, thinking: 'enabled' }).some(p => /billable_output_tokens/.test(p)));
  assert.throws(() => quoteRequest({ ...s.config, thinking: 'enabled' }, wire.body), /billable_output_tokens/);
  const thinking = quoteRequest({ ...s.config, thinking: 'enabled', request_bound: { ...s.config.request_bound, billable_output_tokens: 512 } }, wire.body);
  assert.equal(thinking.output_bound, 512, 'with thinking the route\'s billable ceiling bounds the output, not max_tokens');
});

test('review r8 §4.1: usage above its bound halts the route after the cost is kept; the next request is not sent', async () => {
  const s = setup();
  // completion 65 > max_tokens 64: the assumption behind the quote failed. Cost kept: 10×3 + 90×150 + 65×600 = 52,530.
  queue.push({ body: chat({ usage: { ...USAGE, completion_tokens: 65, total_tokens: 165 } }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'done', arguments: '{}' } }] }, 'tool_calls') });
  await assert.rejects(s.send(), /billing bound violated \(output 65 tokens > bound 64\)/);
  const [row] = s.completed();
  assert.deepEqual([row.cost_status, row.cost_nano, row.tool_calls], ['priced', '52530', 0], 'the reply is priced and kept; nothing of it is dispatched');
  assert.deepEqual(s.spend().find(r => r.name.startsWith('set-'))!.violations, ['output 65 tokens > bound 64']);
  const n = hits;
  queue.push({ body: chat() });
  await assert.rejects(s.send(request(), 2), /route is halted/);
  assert.equal(hits, n, 'halted: nothing more is sent');
  queue.length = 0;
});

test('review r8 §4.1, §5 row 2: model snapshot drift — price and evidence recorded, nothing dispatched, the route halts for every process', async () => {
  const s = setup();
  queue.push({ body: chat({ model: 'deepseek-v9' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'done', arguments: '{"status":"completed"}' } }] }, 'tool_calls') });
  await assert.rejects(s.send(), (err: Error & { retryable?: boolean }) => /reported model deepseek-v9/.test(err.message) && err.retryable === false, '89b20f1 returned the reply: model_drift=true and one executable call');
  const [row] = s.completed();
  assert.deepEqual([row.model_reported, row.cost_status, row.tool_calls, Boolean(row.usage)], ['deepseek-v9', 'price_unresolved', 0, true]);
  assert.deepEqual([s.audit[0].model_drift, s.audit[0].request_id], [true, row.request_id]);
  // Another process (another guard over the same spend ledger) sees the halt and sends nothing.
  const other = new GatewayProvider(s.config, { env: env() });
  const n = hits;
  await assert.rejects(other.send(other.encode(request()), new AbortController().signal), /route is halted \(route stub-route, request .*reported model deepseek-v9/);
  assert.equal(hits, n);
  assert.match(guardFor(s.config).haltReason()!, /deepseek-v9/);
});

test('review r8 §6.5: with stop_on_unknown_cost a reply without usage halts the route (计量不明停批)', async () => {
  const s = setup({ stop_on_unknown_cost: true });
  const body = chat(); delete (body as Record<string, unknown>).usage;
  queue.push({ body });
  await assert.rejects(s.send(), /the cost is unknown \(usage missing\)/);
  assert.equal(s.completed()[0].cost_status, 'usage_missing');
  assert.equal(s.spend().find(r => r.name.startsWith('set-'))!.cost_nano, null, 'the whole reservation stays committed');
  await assert.rejects(s.send(request(), 2), /route is halted/);
});

test('review r8 §4.1: a restart re-reads the spend ledger; a settlement above its reservation, for another request or without one stops every reservation', () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ 'res-000000001.json': '{"seq":1,"nano":"1000","request_id":"a"}', 'set-000000001.json': '{"seq":1,"cost_nano":"2000","request_id":"a"}' }, /cost 2000 above its reservation 1000/],
    [{ 'res-000000001.json': '{"seq":1,"nano":"1000","request_id":"a"}', 'set-000000001.json': '{"seq":1,"cost_nano":"900","request_id":"b"}' }, /names request b, its reservation a/],
    [{ 'set-000000002.json': '{"seq":2,"cost_nano":"5","request_id":"z"}' }, /settlement 2 has no reservation/],
    [{ 'res-000000001.json': '{"seq":1,"nano":"10","request_id":"a"}', 'res-000000002.json': '{"seq":2,"nano":"10","request_id":"a"}' }, /request a holds reservations 1 and 2/]
  ];
  for (const [files, why] of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r8-ledger-'));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const guard = new SpendGuard(10n ** 9n, 10n ** 6n, gatewayConfig(dir).fixed_reference, dir);
    assert.match(guard.audit().join('; '), why);
    assert.throws(() => guard.reserve(), (err: Error) => /does not hold together/.test(err.message) && why.test(err.message), '89b20f1 reserved again');
  }
});

// ---------------------------------------------------------------------------------------------------------------
// §4.1 bullet 5: the route is sealed in the run record and every send checks it

test('review r8 §4.1: a route configuration that changes under a sealed run sends nothing and halts; another configuration is refused at construction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r8-seal-'));
  const config = gatewayConfig(join(dir, 'spend')), sealed = routeSeal(config);
  assert.ok(!('authorization' in sealed.seal) && sealed.seal.authorization_sha256 === authorizationSha(config), 'the authorization enters by its digest only');
  assert.notEqual(routeSeal({ ...config, authorization: { ...config.authorization!, scope: 'more' } }).sha256, sealed.sha256);
  let live = config;
  const provider = new GatewayProvider(config, { env: env(), seal: sealed.sha256, reload: () => live });
  queue.push({ body: chat() });
  await provider.send(provider.encode(request()), new AbortController().signal);
  live = { ...config, allowed_reported_models: ['deepseek-flash', 'deepseek-v9'] };
  const n = hits;
  await assert.rejects(provider.send(provider.encode(request()), new AbortController().signal), /differs from the route sealed in the run record/);
  assert.equal(hits, n, '89b20f1 has no seal: the re-read configuration was used as is');
  assert.match(guardFor(config).haltReason()!, /differs from the route sealed/);
  assert.throws(() => new GatewayProvider({ ...config, thinking: 'enabled', request_bound: { ...config.request_bound, billable_output_tokens: 128 } }, { env: env(), seal: sealed.sha256 }), /not the route sealed/);
  queue.length = 0;
});

test('review r8 §4.1: the manifest (and so the frozen run record) carries the route seal; the session reads halts per route', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r8-describe-')), file = join(dir, 'gateway.json'), config = gatewayConfig(join(dir, 'spend'));
  writeFileSync(file, JSON.stringify(config));
  const run = validateRunConfig({ providers: { flash: { kind: 'gateway', model: 'deepseek-flash', config_file: file } }, prices: 'x' });
  const [entry] = describeProviders(run);
  assert.equal(entry.options!.route_seal_sha256, routeSeal(config).sha256);
  assert.deepEqual(entry.options!.route, routeSeal(config).seal);
  const [route] = gatewayRoutes(run);
  assert.equal(route.haltReason(), null);
  guardFor(config).halt('test halt', {});
  assert.match(route.haltReason()!, /test halt/);
});

// ---------------------------------------------------------------------------------------------------------------
// §4.1 bullet 4: settlement unique in both directions

const ROW = (request_id: string, gateway: string | null): GatewayLedgerRow => ({ request_id, outcome: 'ok', usage: { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90 }, usage_bad: [], cost_status: 'priced', cost_nano: '15330', currency: 'USD', gateway_request_id: gateway });
const BILL = (key: string, gateway: string, patch: Partial<BillingEvent> = {}): BillingEvent => ({ billing_scope_ref: 'scope-test', event_key: key, gateway_request_id: gateway, currency: 'USD', amount_nano: '15330', status: 'settled', voucher_ref: `v-${key}`, ...patch });
const FIXED = { currency: 'USD' as const, input_cache_hit: 0.003, input_plain: 0.15, output: 0.6 };

test('review r8 §4.1: two local requests on one 15,330 bill are pending, never closed (89b20f1: closed=true, 30,660 allocated against 15,330)', () => {
  const two = reconcile([ROW('r1', 'gw-1'), ROW('r2', 'gw-1')], [BILL('bill-1', 'gw-1')], FIXED, 'scope-test');
  assert.equal(two.totals.settlement.closed, false);
  assert.deepEqual(two.requests.map(r => r.settlement_nano), [null, null], 'neither request is settled');
  assert.match(two.totals.settlement.reasons.join('; '), /bill-1: matched by 2 requests \(r1, r2\)/);
  // One request, one event: closes; the same billing row twice is one event.
  const one = reconcile([ROW('r1', 'gw-1')], [BILL('bill-1', 'gw-1'), BILL('bill-1', 'gw-1')], FIXED, 'scope-test');
  assert.deepEqual([one.totals.settlement.closed, one.totals.settlement.by_currency, one.totals.settlement.difference_to_fixed_nano], [true, { USD: '15330' }, '0']);
  // Two different rows under one event key: ambiguous, pending.
  const differ = reconcile([ROW('r1', 'gw-1')], [BILL('bill-1', 'gw-1'), BILL('bill-1', 'gw-1', { amount_nano: '16000' })], FIXED, 'scope-test');
  assert.deepEqual([differ.totals.settlement.closed, differ.requests[0].settlement_nano], [false, null]);
  assert.match(differ.totals.settlement.reasons.join(), /two different billing rows/);
  // Another billing scope is not this route's bill; an event no request matches keeps it open too.
  assert.equal(reconcile([ROW('r1', 'gw-1')], [BILL('bill-1', 'gw-1', { billing_scope_ref: 'other' })], FIXED, 'scope-test').totals.settlement.closed, false);
  const extra = reconcile([ROW('r1', 'gw-1')], [BILL('bill-1', 'gw-1'), BILL('bill-2', 'gw-9')], FIXED, 'scope-test');
  assert.deepEqual([extra.totals.settlement.closed, extra.requests[0].settlement_nano], [false, '15330']);
  assert.match(extra.totals.settlement.reasons.join(), /bill-2: matches no request/);
});

// ---------------------------------------------------------------------------------------------------------------
// §4.1 bullet 3: tool calls and finish

test('review r8 §4.1: a white-space tool-call id refuses the reply (the id is never trimmed), arguments must be an object, finish and calls must agree', () => {
  const body = (calls: unknown[], finish = 'tool_calls') => JSON.stringify(chat({}, { role: 'assistant', content: null, tool_calls: calls }, finish));
  const call = (id: string, args = '{"status":"completed"}') => ({ id, type: 'function', function: { name: 'done', arguments: args } });
  const gateway = (text: string) => normalizeGateway({ status: 200, bodyText: text, ids: { gateway_request: null, gateway_response: null, upstream_request: null, upstream_response: null }, received_at: '', body_sha256: sha256(text) }, GATEWAY_MAPPING_V1, ['deepseek-flash']);
  const refused: Array<[string, RegExp]> = [
    [body([call(' ')]), /no id/], [body([call('\t\n')]), /no id/], [body([call('a', '[1]')]), /not a JSON object/], [body([call('a', '5')]), /not a JSON object/],
    [body([call('a', 'null')]), /not a JSON object/], [body([call('a')], 'stop'), /finish_reason stop with 1 tool call/], [body([], 'tool_calls'), /tool_calls without any tool call/]
  ];
  for (const [text, why] of refused) {
    assert.throws(() => decodeChatBody({ status: 200, bodyText: text }), (err: Error & { retryable?: boolean }) => why.test(err.message) && err.retryable === false, `chat: 89b20f1 dispatched ${text.slice(0, 120)}`);
    const g = gateway(text);
    assert.ok(g.error && why.test(g.error.message) && g.reply === null, `gateway: ${text.slice(0, 120)}`);
  }
  const padded = decodeChatBody({ status: 200, bodyText: body([call(' call_1 ')]) });
  assert.deepEqual(padded.reply.toolCalls.map(c => c.id), [' call_1 '], 'an id with spaces around it is kept exactly');
  assert.equal(decodeChatBody({ status: 200, bodyText: body([call('k')], 'length') }).reply.toolCalls.length, 0, 'a cut reply\'s calls are still dropped, not refused');
});

// ---------------------------------------------------------------------------------------------------------------
// Stop conditions of the scripts

test('review r8 §4.1: the field probe stops at the first failure and its command exits non-zero', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r8-probe-'));
  queue.push({ status: 500, body: { error: 'down' } }, { body: chat() });
  const before = hits;
  const summary = await probeGateway(gatewayConfig(join(dir, 'spend'), { spend_cap: { reference_nano: '100000000', reserve_per_request_nano: '5000000' } }), join(dir, 'probe'), { env: env(), now: () => OFF_PEAK });
  assert.equal(hits - before, 1, '89b20f1 sent the repeat after the first failure');
  assert.deepEqual([summary.complete, summary.stopped_at, summary.results.length, probeExitCode(summary)], [false, 'fixed-prefix', 1, 1]);
  queue.length = 0;
});

test('review r8 §4.1: summarize --require-formal exits non-zero on a diagnostic result, zero on a formal one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r8-formal-')), run = join(dir, 'run');
  writePlan(run, { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: 'r8-formal' });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(repoRoot, 'benchmarks', 'ablation', 'prices', 'scripted-test.json') }));
  await runWorker(run, loadRunConfig(join(dir, 'run.json')), { worker: 0, workers: 1 });
  assert.equal(await main(['summarize', '--run', run, '--require-formal']), 0);
  appendFileSync(join(shardDir(run, 0), 'observations.jsonl'), '{"type":"after the seal"}\n');
  assert.equal(await main(['summarize', '--run', run]), 0, 'without the flag a diagnostic summary still exits 0 (printing only)');
  assert.equal(await main(['summarize', '--run', run, '--require-formal']), 1);
});

test('review r8 §5 row 2: a batch stop condition stops the batch before the next attempt (自动中止)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r8-halt-')), run = join(dir, 'run');
  writePlan(run, { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }, { id: 'contact-edit' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: 'r8-halt' });
  const config = validateRunConfig({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(repoRoot, 'benchmarks', 'ablation', 'prices', 'scripted-test.json') });
  let started = 0;
  await assert.rejects(runWorker(run, config, { worker: 0, workers: 1, hooks: { afterAttemptStarted: async () => { started++; } }, halted: () => (started >= 1 ? 'route stub: test halt' : null) }), /The batch is halted \(route stub: test halt\)/);
  assert.equal(started, 1, 'the second cell never started');
  const sealed = readRows<{ type: string }>(join(shardDir(run, 0), 'attempts.jsonl')).rows.filter(r => r.type === 'cell_sealed');
  assert.equal(sealed.length, 1, 'the first cell was sealed before the batch stopped');
});

// ---------------------------------------------------------------------------------------------------------------
// §4.2 item 1: the verifier does not inherit the gateway's environment

test('review r8 §4.2: the verifier process starts with a minimal environment; gateway endpoint, key and configuration variables never reach it', async () => {
  const markers = { WM_GATEWAY_URL: 'https://marker.invalid', WM_GATEWAY_KEY: 'sk-marker', WM_GATEWAY_CONFIG: 'C:\\marker.json', DEEPSEEK_API_KEY: 'sk-marker', COMPANY_GATEWAY_TOKEN: 'marker' };
  const saved = Object.fromEntries(Object.keys(markers).map(k => [k, process.env[k]]));
  Object.assign(process.env, markers);
  try {
    const run = join(mkdtempSync(join(tmpdir(), 'wm-abl-r8-verifier-')), 'run'), dir = join(run, 'shards', 'w0');
    writePlan(run, { study: 's', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: 'r8-verifier' });
    const stand = await VerifierClient.start(dir, { entry: join(import.meta.dirname, 'ablation_r8_env_child.ts') });
    const keys = JSON.parse(stand.version) as string[];
    await stand.close();
    for (const name of Object.keys(markers)) assert.ok(!keys.includes(name), `${name} reached the verifier (89b20f1 spawned it with the session's whole environment)`);
    assert.ok(keys.some(k => k.toUpperCase() === 'PATH'), JSON.stringify(keys));
    const real = await VerifierClient.start(dir);
    assert.match(real.version, /./, 'the real verifier starts with that environment');
    await real.close();
  } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});
