import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AttemptRow } from '../attempts.js';
import { loadRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir, ShardLedger } from '../ledger.js';
import { billingFacts, costOf } from '../costs.js';
import { ProviderMeter, type CompletedRow, type RequestRow, type SentRow } from '../meter.js';
import { expandPlan, validatePlanConfig, writePlan, type PlanConfig } from '../plan.js';
import { loadPriceTable } from '../prices.js';
import { decodeChatBody, extractChatUsage, OpenAIChatProvider } from '../providers/openaiChat.js';
import { extractResponsesUsage } from '../providers/openaiResponses.js';
import type { Transport } from '../providers/types.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Review r5 §4.2 and §5 (实测 / 离线实测): one cell once, costs recomputable from usage, conservation of usage fields,
 * and a summary that refuses unit costs when the ledger does not close.
 */

const repo = join(import.meta.dirname, '../../..');
const scriptedPrices = join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json');
const realPrices = loadPriceTable(join(repo, 'benchmarks', 'ablation', 'prices', '2026-12-20.json'));
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `wm-abl-review-${name}-`));

function simRun(name: string, tasks = [{ id: 'order-lookup' }], arms: PlanConfig['arms'] = ['L0', 'L2'], config: object = {}) {
  const dir = tmp(name);
  writePlan(join(dir, 'run'), { study: 'review', release: 'fixture-1', benchmark: 'fixture', tasks, arms, reps: 1, models: ['scripted'], seed: name });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: scriptedPrices, ...config }));
  return { runDir: join(dir, 'run'), config: join(dir, 'run.json'), dir };
}

test('review §5: task ids 1 and "1" are one key: the plan input is rejected, not expanded twice', () => {
  const cfg = { study: 's', release: 'r', benchmark: 'b', tasks: [{ id: 1 }, { id: '1' }], arms: ['L0'], reps: 1, models: ['m'], seed: 's' } as unknown as PlanConfig;
  assert.ok(validatePlanConfig(cfg).length > 0, 'mixed-type ids are accepted');
  assert.throws(() => expandPlan(cfg));
});

test('review §5: re-sharding a finished run does not run a sealed cell again (2 cells must not become 3 successes)', async () => {
  const { runDir, config } = simRun('reshard');
  await runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 1 });
  await runWorker(runDir, loadRunConfig(config), { worker: 1, workers: 2 }).catch(() => undefined);
  const groups = summarizeRun(runDir).groups;
  assert.equal(groups.reduce((n, g) => n + g.strict_success, 0), 2);
});

test('review §5: two sessions of the same shard at the same time are refused (single writer)', async () => {
  const { runDir, config } = simRun('twowriters', [{ id: 'order-lookup' }, { id: 'contact-edit' }]);
  const results = await Promise.allSettled([runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 1 }), runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 1 })]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1, 'exactly one session gets the shard');
  const sealed = readRows<AttemptRow>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows.filter(r => r.type === 'cell_sealed');
  assert.equal(sealed.length, new Set(sealed.map(r => (r as { cell: string }).cell)).size);
});

test('review §5: shards of one run with different settings are refused (40 turns vs 1 turn)', async () => {
  const { runDir, config, dir } = simRun('drift', [{ id: 'order-lookup' }, { id: 'contact-edit' }]);
  writeFileSync(join(dir, 'one-turn.json'), JSON.stringify({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: scriptedPrices, limits: { maxTurns: 1 } }));
  await runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 2 });
  await runWorker(runDir, loadRunConfig(join(dir, 'one-turn.json')), { worker: 1, workers: 2 }).catch(() => undefined);
  assert.ok(verifyLedger(runDir).problems.length > 0 || readRows(join(shardDir(runDir, 1), 'manifests.jsonl')).rows.length === 0, 'a shard with other limits was accepted');
});

test('review §5: a request appended after sealing, with an amount that disagrees with its usage, fails verification and gets no unit cost', async () => {
  const { runDir, config } = simRun('appended', [{ id: 'order-lookup' }], ['L0']);
  await runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 1 });
  assert.deepEqual(verifyLedger(runDir).problems, []);
  const path = ledgerPath(shardDir(runDir, 0), 'requests');
  const rows = readRows<RequestRow>(path).rows;
  const sent = rows.find((r): r is SentRow => r.phase === 'sent')!, done = rows.find((r): r is CompletedRow => r.phase === 'completed')!;
  appendFileSync(path, JSON.stringify({ ...sent, request_id: 'forged-1' }) + '\n' + JSON.stringify({ ...done, request_id: 'forged-1', response_id: 'forged-resp', cost_nano: String(500_000_000n + BigInt(done.cost_nano ?? 0)) }) + '\n' + JSON.stringify({ ...sent, request_id: 'forged-2' }) + '\n');
  // Review r6 §2.4: rows appended after the attempt records are outside every record's range: never counted, never formal.
  assert.match(verifyLedger(runDir).warnings.join(), /after the last attempt record/);
  assert.ok(verifyLedger(runDir, 'publishable').problems.length > 0, 'verify-ledger accepted rows appended after sealing');
  const summary = summarizeRun(runDir);
  assert.ok(summary.gate.formal === false && !Object.values(summary.groups[0].unit_cost.strict).some(v => /^\d/.test(v)), 'a unit cost was reported over a ledger that does not verify');
});

test('review §5: action rows with a repeated id, an unknown request and the wrong cell fail verification', async () => {
  const { runDir, config } = simRun('actions', [{ id: 'order-lookup' }], ['L0']);
  await runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 1 });
  const attempt = readRows<AttemptRow>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows.find(r => r.type === 'attempt_started') as { attempt_id: string };
  const row = { action_id: 'dup', attempt_id: attempt.attempt_id, cell: 'not/the/cell', turn: 1, request_id: 'no-such-request', tool_call_id: 'x', tool: 'act', args: {}, micro_actions: 99, ok: true };
  appendFileSync(ledgerPath(shardDir(runDir, 0), 'actions'), JSON.stringify(row) + '\n' + JSON.stringify(row) + '\n');
  assert.ok(verifyLedger(runDir, 'publishable').problems.length > 0);
  assert.equal(summarizeRun(runDir).groups[0].tool_calls, 1, 'the appended rows are never counted (only the done call)');
});

test('review §4.2: usage that does not add up is not priced (hit + miss != prompt; writes that exceed the input)', () => {
  const chat = extractChatUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 80, completion_tokens: 3, total_tokens: 103 });
  assert.equal(chat.tokens, null, 'priced over a prompt split that does not add up');
  const negative = extractChatUsage({ prompt_tokens: 5, prompt_cache_hit_tokens: -5, prompt_cache_miss_tokens: 10, completion_tokens: 3 });
  assert.equal(negative.tokens, null);
  const responses = extractResponsesUsage({ input_tokens: 100, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 30, cache_write_tokens_details: { ttl_30m_tokens: 20, ttl_12h_tokens: 20 } }, output_tokens: 1, total_tokens: 101 });
  assert.equal(responses.tokens, null, 'ttl split 40 != writes 30');
  const reasoning = extractChatUsage({ prompt_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10, completion_tokens: 3, total_tokens: 13, completion_tokens_details: { reasoning_tokens: 9 } });
  assert.equal(reasoning.tokens, null, 'reasoning 9 > output 3');
});

test('review §4.2: a non-200 response that reports usage keeps it', () => {
  try {
    decodeChatBody({ status: 503, bodyText: JSON.stringify({ id: 'r', usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10, completion_tokens: 0, total_tokens: 10 } }) });
    assert.fail('expected an error');
  } catch (err) {
    assert.ok((err as { usageRaw?: unknown }).usageRaw, 'the usage of a failed response was dropped');
  }
});

test('review §4.2: the same response id twice, first without usage then with it, is costed once and its reply turn still counts', async () => {
  const dir = tmp('dedup');
  const ledger = new ShardLedger(dir);
  const meter = new ProviderMeter(ledger, realPrices, () => new Date('2025-12-23T14:40:00Z'));
  const body = (usage?: object) => JSON.stringify({ id: 'same', object: 'chat.completion', created: 1_766_500_800, model: 'deepseek-flash', choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'stop' }], ...(usage ? { usage } : {}) });
  const replies = [body(), body({ prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20 })];
  const transport: Transport = async () => ({ status: 200, bodyText: replies.shift()! });
  const provider = new OpenAIChatProvider({ model: 'deepseek-flash', transport });
  const request = { system: 's', transcript: [{ role: 'user' as const, content: 'x' }], tools: [], sampling: {} };
  await meter.send(provider, request, { attempt_id: 'a', cell: 'c', turn: 1, retry: 0, parent: null }, AbortSignal.timeout(5000));
  await meter.send(provider, request, { attempt_id: 'a', cell: 'c', turn: 2, retry: 0, parent: null }, AbortSignal.timeout(5000));
  ledger.close();
  const facts = billingFacts([{ shard: 'w0', rows: readRows<RequestRow>(ledgerPath(dir, 'requests')).rows }], realPrices.table);
  // Review r6 §2.2: three counts apart. Transmissions with valid usage 1 / 2; one billing event; allocated to one cell.
  // Review r7 §2.3 (stricter): without settlement evidence the event is pending, not priced once.
  assert.deepEqual(facts.transmissions.map(f => f.usage), ['missing', 'valid']);
  assert.deepEqual(facts.events.map(e => [e.state, e.members.length, e.cost, e.allocated?.cell]), [['attribution_pending', 2, null, 'c']]);
  assert.deepEqual(facts.transmissions.map(f => f.replied), [true, true], 'both replies are reply turns, whatever the event grouping says');
});

test('review §4.2: a cancelled backoff returns at once, records the time actually waited and sends nothing more', async () => {
  const ledger = new ShardLedger(tmp('backoff'));
  const meter = new ProviderMeter(ledger, realPrices);
  let sends = 0;
  const provider = new OpenAIChatProvider({ model: 'deepseek-flash', transport: async () => { sends++; return { status: 503, bodyText: '{}' }; } });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 25);
  const started = performance.now();
  const failure = await meter.sendWithRetry(provider, { system: 's', transcript: [], tools: [], sampling: {} }, { attempt_id: 'a', cell: 'c', turn: 1 }, { maxRetries: 3, backoffMs: [1000] }, controller.signal).catch(err => err as { waitedMs?: number });
  ledger.close();
  assert.ok(performance.now() - started < 500);
  assert.equal(sends, 1, 'a request was sent after the cancel');
  assert.ok((failure as { waitedMs?: number }).waitedMs! < 500, `recorded ${(failure as { waitedMs?: number }).waitedMs} ms of waiting`);
});

test('review §5: appending is fine for resuming but not for publishing; a missing shard gives a diagnostic summary only', async () => {
  const { runDir, config } = simRun('publishable', [{ id: 'order-lookup' }, { id: 'contact-edit' }], ['L0']);
  await runWorker(runDir, loadRunConfig(config), { worker: 0, workers: 2 });
  assert.deepEqual(verifyLedger(runDir, 'recoverable').problems, []);
  assert.match(verifyLedger(runDir, 'publishable').problems.join(), /shard w1 is missing/);
  const partial = summarizeRun(runDir);
  assert.equal(partial.gate.formal, false);
  assert.ok(partial.groups.every(g => g.unit_cost.withheld && !Object.keys(g.unit_cost.strict).length), 'no unit cost from a run with a missing shard');
  await runWorker(runDir, loadRunConfig(config), { worker: 1, workers: 2 });
  assert.deepEqual(verifyLedger(runDir, 'publishable').problems, []);
  assert.equal(summarizeRun(runDir).gate.formal, true);
  // A well-formed row appended after the last seal: recoverable (a resume would seal it), not publishable.
  const path = ledgerPath(shardDir(runDir, 0), 'observations');
  appendFileSync(path, JSON.stringify(readRows<object>(path).rows[0] ?? { type: 'note', attempt_id: readRows<{ attempt_id: string }>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows[0].attempt_id, cell: readRows<{ cell: string }>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows[0].cell }) + '\n');
  assert.deepEqual(verifyLedger(runDir, 'recoverable').problems, []);
  assert.match(verifyLedger(runDir, 'publishable').problems.join(), /after the last seal/);
  assert.equal(summarizeRun(runDir).gate.formal, false);
});

test('review §4.2: the reported model and the pricing time must fix one rate; otherwise unresolved, not guessed', () => {
  const usage = { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20 };
  const base = { provider: 'openai-chat', model_requested: 'deepseek-flash', model_reported: 'deepseek-flash', sent_at: '2026-12-19T02:00:00Z', received_at: '2026-12-19T02:00:01Z', provider_created_at: '2026-12-19T02:00:01Z', service_tier: null, usage };
  assert.deepEqual([costOf(base, realPrices.table).cost_status, costOf(base, realPrices.table).priced_at_source], ['priced', 'provider']);
  assert.match(costOf({ ...base, model_reported: 'deepseek-other' }, realPrices.table).price_note ?? '', /reported model/);
  assert.equal(costOf({ ...base, model_reported: null }, realPrices.table).cost_status, 'price_unresolved');
  const local = costOf({ ...base, provider_created_at: null }, realPrices.table);
  assert.deepEqual([local.cost_status, local.priced_at_source], ['priced', 'request_window'], 'a Saturday window has one rate');
  const withCalendar = structuredClone(realPrices.table);
  withCalendar.models['deepseek-flash'].time_window!.calendars!.cn_public_holidays = { years_covered: [2026], dates: [] };
  const crossing = costOf({ ...base, sent_at: '2026-12-21T00:59:59Z', received_at: '2026-12-21T01:00:02Z', provider_created_at: null }, withCalendar);
  assert.match(`${crossing.cost_status} ${crossing.price_note}`, /price_unresolved .*request window/, 'a request spanning off-peak and peak without a provider time is not priced');
});
