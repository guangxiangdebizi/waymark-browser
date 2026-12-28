import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { preflight, repoRoot, validateRunConfig } from '../config.js';
import { billingFacts } from '../costs.js';
import type { GatewayConfig } from '../gateway/config.js';
import { GATEWAY_MAPPING_V1, mappingSha } from '../gateway/normalize.js';
import { ledgerPath, readRows, ShardLedger } from '../ledger.js';
import { ProviderMeter, type CompletedRow, type RequestRow } from '../meter.js';
import type { PlanFile } from '../plan.js';
import { loadPriceTable } from '../prices.js';
import { GatewayProvider } from '../providers/gateway.js';
import { decodeChatBody, OpenAIChatProvider } from '../providers/openaiChat.js';
import { OpenAIResponsesProvider } from '../providers/openaiResponses.js';
import type { ProviderError } from '../providers/types.js';

/**
 * Review r7 §5 row 2 (闭合证据和网关离线链), against local stubs only: no generic direct connection on any path a run
 * can take, the ids the route returns are captured (the route's request id is the billing event identity), a tool call
 * without a usable id never becomes the string "undefined" and nothing of a malformed reply is dispatched, a cancelled
 * request keeps its reservation, and the spend cap holds across processes. Red on d437292 where marked.
 */

const run = promisify(execFile);
let server: Server, origin = '', hits = 0;
const queue: Array<{ status?: number; body: unknown; headers?: Record<string, string>; delayMs?: number }> = [];
before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits++;
      const step = queue.shift() ?? { status: 200, body: chat() };
      const go = () => { if (res.destroyed) return; res.writeHead(step.status ?? 200, { 'content-type': 'application/json', ...step.headers }); res.end(JSON.stringify(step.body)); };
      if (step.delayMs) setTimeout(go, step.delayMs); else go();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const OFF_PEAK = new Date('2027-01-04T12:00:00Z');
const USAGE = { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90 };
function chat(extra: Record<string, unknown> = {}, message: Record<string, unknown> = { role: 'assistant', content: 'ok' }, finish = 'stop') {
  return { id: `resp-${Math.random().toString(36).slice(2)}`, object: 'chat.completion', created: Math.floor(OFF_PEAK.getTime() / 1000), model: 'deepseek-flash', choices: [{ index: 0, message, finish_reason: finish }], usage: USAGE, ...extra };
}
const request = () => ({ system: 's', transcript: [{ role: 'user' as const, content: 'x' }], tools: [], sampling: {} });
const prices = loadPriceTable(join(repoRoot, 'benchmarks', 'ablation', 'prices', '2026-12-20.json')).table;

function gatewayConfig(spendLedger: string, patch: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    schema: 'wm-gateway-config/1', kind: 'company-deepseek-chat', route_id: 'stub-route', endpoint_ref: 'WM_TEST_GW_URL', credential_ref: 'WM_TEST_GW_KEY', billing_scope_ref: 'scope-test',
    model: 'deepseek-flash', allowed_reported_models: ['deepseek-flash'], allowed_paths: ['/chat/completions'], mapping_version: GATEWAY_MAPPING_V1.version, mapping_sha: mappingSha(GATEWAY_MAPPING_V1),
    thinking: 'disabled', timeout_ms: 2000, stream: false, transport: 'loopback-stub', id_headers: ['x-request-id'], fixed_reference: { currency: 'USD', input_cache_hit: 0.003, input_plain: 0.15, output: 0.6 },
    // Review r8 §4.1: the old 10,000 reservation did not cover one 15,330 request. The reservation now covers the worst-case
    // quote (10^6 here) and the cap is reservation + 10,000, so after one request (15,330) the next reservation is refused.
    spend_cap: { reference_nano: '1010000', reserve_per_request_nano: '1000000' }, authorization: { by: 'offline-test', at: '2026-12-20', scope: 'local stub only' }, spend_ledger: spendLedger,
    request_bound: { max_output_tokens: 64, billable_output_tokens: null, overhead_tokens_base: 256, overhead_tokens_per_item: 16, worst_rates: { currency: 'USD', input: 0.3, output: 1.2 } }, stop_on_unknown_cost: false, ...patch
  } as GatewayConfig;
}
const env = () => ({ WM_TEST_GW_URL: `${origin}/v1`, WM_TEST_GW_KEY: 'k' }) as NodeJS.ProcessEnv;

test('review r7 §5 row 2: a Chat Completions tool call without a usable id, a duplicated id, another type or cut arguments dispatches nothing', () => {
  const body = (calls: unknown[]) => JSON.stringify(chat({}, { role: 'assistant', content: null, tool_calls: calls }, 'tool_calls'));
  const call = (id: unknown, args = '{"status":"completed"}', type = 'function') => ({ ...(id === undefined ? {} : { id }), type, function: { name: 'done', arguments: args } });
  for (const [calls, why] of [[[call(undefined)], /no id/], [[call('')], /no id/], [[call('a'), call('a')], /duplicated id/], [[call('b', '{}', 'code')], /type/], [[call('c', '{"status":')], /complete JSON/]] as Array<[unknown[], RegExp]>) {
    assert.throws(() => decodeChatBody({ status: 200, bodyText: body(calls) }), (err: ProviderError) => why.test(err.message) && err.retryable === false, `d437292 dispatched ${JSON.stringify(calls)} (a missing id became "undefined")`);
  }
  const ok = decodeChatBody({ status: 200, bodyText: body([call('call_7')]) });
  assert.deepEqual(ok.reply.toolCalls.map(c => c.id), ['call_7']);
});

test('review r7 §5 row 2: no generic direct connection: a provider without an explicit endpoint and key variable sends nothing anywhere', async () => {
  const chat2 = new OpenAIChatProvider({ model: 'deepseek-flash' }), responses = new OpenAIResponsesProvider({ model: 'gpt-6.1-terra' });
  for (const p of [chat2, responses]) {
    assert.ok(!/deepseek\.com|openai\.com/.test(p.encode(request()).url), `d437292 defaulted to ${p.encode(request()).url}`);
    await assert.rejects(p.send(p.encode(request()), new AbortController().signal), /no endpoint/);
  }
  const plan = { schema: 'wm-ablation-plan/1', config: { study: 's', release: 'r', benchmark: 'b', tasks: [{ id: 't' }], arms: ['L0'], reps: 1, models: ['flash'], seed: 'x' }, count: 1, cells_sha256: '' } as PlanFile;
  const refused = (spec: Record<string, unknown>) => { try { preflight(validateRunConfig({ providers: { flash: spec }, prices: 'x' }), plan, prices); return null; } catch (err) { return (err as Error).message; } };
  assert.match(String(refused({ kind: 'openai-chat', model: 'deepseek-flash' })), /base_url/);
  assert.match(String(refused({ kind: 'openai-chat', model: 'deepseek-flash', base_url: 'https://api.deepseek.com', api_key_env: 'K' })), /gateway/);
});

test('review r7 §5 row 2: the ids the route returns are captured; its request id is the billing event identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r7-gw-ids-'));
  const provider = new GatewayProvider(gatewayConfig(join(dir, 'spend'), { spend_cap: { reference_nano: '100000000', reserve_per_request_nano: '1000000' } }), { env: env() });
  const meter = new ProviderMeter(new ShardLedger(dir), { table: prices }, () => OFF_PEAK);
  const same = chat({ id: 'resp-shared' });
  queue.push({ body: same, headers: { 'x-request-id': 'gw-1' } }, { body: same, headers: { 'x-request-id': 'gw-2' } }, { body: same, headers: { 'x-request-id': 'gw-2' } });
  for (let i = 0; i < 3; i++) await meter.send(provider, request(), { attempt_id: 'att', cell: 'cell', turn: i + 1, retry: 0, parent: null });
  const rows = readRows<RequestRow>(ledgerPath(dir, 'requests')).rows;
  const completed = rows.filter((r): r is CompletedRow => r.phase === 'completed') as Array<CompletedRow & { billing_event_id?: string | null; response_ids?: Record<string, string> }>;
  assert.deepEqual(completed.map(r => r.billing_event_id), ['gw-1', 'gw-2', 'gw-2'], 'd437292 kept no id header');
  assert.deepEqual(completed[0].response_ids, { 'x-request-id': 'gw-1' });
  const events = billingFacts([{ shard: 'w0', rows }], prices).events.map(e => [e.members.length, e.state]).sort();
  assert.deepEqual(events, [[1, 'priced'], [2, 'attribution_pending']], 'one billing id twice is one event without settlement evidence; another id is its own event');
});

test('review r7 §5 row 2: a request cancelled in flight keeps its reservation and its cost is not known', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r7-gw-cancel-'));
  const provider = new GatewayProvider(gatewayConfig(join(dir, 'spend'), { spend_cap: { reference_nano: '100000000', reserve_per_request_nano: '1000000' } }), { env: env() });
  const meter = new ProviderMeter(new ShardLedger(dir), { table: prices }, () => OFF_PEAK);
  queue.push({ body: chat(), delayMs: 500 });
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 50);
  await assert.rejects(meter.send(provider, request(), { attempt_id: 'att', cell: 'cell', turn: 1, retry: 0, parent: null }, cancel.signal));
  const [row] = readRows<CompletedRow>(ledgerPath(dir, 'requests')).rows.filter(r => r.phase === 'completed');
  assert.deepEqual([row.outcome === 'network' || row.outcome === 'timeout', row.cost_status, row.http_status], [true, 'usage_missing', null]);
});

test('review r7 §5 row 2: the spend cap holds across processes (one ledger of reservations per route)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r7-gw-spend-')), file = join(dir, 'gateway.json');
  writeFileSync(file, JSON.stringify(gatewayConfig(join(dir, 'spend'))));
  // Asynchronously: the stub runs in this process and must keep answering while a child waits for it.
  const child = async () => (await run(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'ablation_r7_spend_child.ts'), file, `${origin}/v1`], { cwd: repoRoot, encoding: 'utf8' })).stdout.trim();
  const before = hits;
  const first = await child(), second = await child();
  assert.equal(first, 'sent');
  assert.match(second, /^refused .*spend cap/, `d437292: the second process sent too (${second}); its cap was per process`);
  assert.equal(hits - before, 1, 'one request reached the stub');
});
