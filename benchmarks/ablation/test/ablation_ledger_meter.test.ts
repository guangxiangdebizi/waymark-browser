import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkSeals, JsonlAppender, ledgerPath, readRows, sealShard, ShardLedger } from '../ledger.js';
import { billingFacts } from '../costs.js';
import { ProviderMeter, type CompletedRow, type RequestRow } from '../meter.js';
import { formatNano, loadPriceTable, nanoPerToken, priceRequest, validatePriceTable, type PriceTable } from '../prices.js';
import { OpenAIChatProvider } from '../providers/openaiChat.js';
import { ProviderError, type Transport } from '../providers/types.js';

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `wm-abl-${name}-`));
const prices = loadPriceTable(join(import.meta.dirname, '..', 'prices', '2026-12-20.json'));
const tokens = (t: Partial<Record<string, number>>) => ({ input_plain: 0, input_cache_hit: 0, input_cache_write_30m: 0, input_cache_write_12h: 0, output: 0, input_total: 0, ...t });

test('JSONL rows survive a torn tail; seals allow appends and catch rewrites', () => {
  const dir = tmp('ledger');
  const ledger = new ShardLedger(dir);
  ledger.write('attempts', { type: 'a', n: 1 }, true);
  ledger.write('attempts', { type: 'a', n: 2 });
  ledger.close();
  appendFileSync(ledgerPath(dir, 'attempts'), '{"type":"a","n":'); // what a kill during a write could leave
  const reopened = new JsonlAppender(ledgerPath(dir, 'attempts'));
  reopened.append({ type: 'a', n: 3 });
  reopened.close();
  const read = readRows<{ n: number }>(ledgerPath(dir, 'attempts'));
  assert.deepEqual(read.rows.map(r => r.n), [1, 2, 3]);
  assert.equal(read.invalid.length, 1);
  const seal = sealShard(dir);
  assert.equal(seal.files.attempts.rows, 4);
  appendFileSync(ledgerPath(dir, 'attempts'), JSON.stringify({ type: 'a', n: 4 }) + '\n');
  assert.deepEqual(checkSeals(dir).problems, [], 'appending after a seal is fine');
  const text = readFileSync(ledgerPath(dir, 'attempts'), 'utf8');
  writeFileSync(ledgerPath(dir, 'attempts'), text.replace('"n":1', '"n":7'));
  assert.match(checkSeals(dir).problems.join(), /sealed prefix changed/);
  const evidence = new ShardLedger(dir).writeEvidence('att-1', { schema: 'x' });
  assert.equal(evidence.file, 'evidence/att-1.json');
  assert.equal(evidence.sha256.length, 64);
});

test('price tables: exact nano arithmetic, DeepSeek windows, OpenAI tiers and cache writes, unresolved instead of guessed', () => {
  assert.deepEqual(validatePriceTable(prices.table), []);
  assert.equal(nanoPerToken(0.003), 3n);
  assert.equal(nanoPerToken(0.125), 125n);
  assert.throws(() => nanoPerToken(0.0001));
  // DeepSeek flash, Saturday 2026-12-19 02:00 UTC: off-peak (weekend). hit 1000 x 3 + miss 2000 x 150 + out 500 x 600 nano.
  const weekend = priceRequest(prices.table, 'deepseek-flash', tokens({ input_cache_hit: 1000, input_plain: 2000, output: 500, input_total: 3000 }), { priced_at: '2026-12-19T02:00:00Z' });
  assert.deepEqual(weekend.status === 'priced' && [weekend.rate_key, weekend.cost_nano, weekend.currency], ['off-peak', 3000n + 300_000n + 300_000n, 'USD']);
  assert.equal(formatNano(603_000), '0.000603000');
  const weekdayNight = priceRequest(prices.table, 'deepseek-flash', tokens({ output: 1 }), { priced_at: '2026-12-21T12:00:00Z' });
  assert.equal(weekdayNight.status === 'priced' && weekdayNight.rate_key, 'off-peak');
  const weekdayPeak = priceRequest(prices.table, 'deepseek-flash', tokens({ output: 1 }), { priced_at: '2026-12-21T02:30:00Z' });
  assert.equal(weekdayPeak.status, 'price_unresolved', 'a weekday peak hour needs the holiday calendar for that year');
  const withCalendar: PriceTable = structuredClone(prices.table);
  withCalendar.models['deepseek-flash'].time_window!.calendars!.cn_public_holidays = { years_covered: [2026], dates: ['2026-10-01'] };
  const peak = priceRequest(withCalendar, 'deepseek-flash', tokens({ output: 1000 }), { priced_at: '2026-12-21T02:30:00Z' });
  assert.deepEqual(peak.status === 'priced' && [peak.rate_key, peak.cost_nano], ['peak', 1_200_000n]);
  const holiday = priceRequest(withCalendar, 'deepseek-flash', tokens({ output: 1000 }), { priced_at: '2026-10-01T02:30:00Z' });
  assert.equal(holiday.status === 'priced' && holiday.rate_key, 'off-peak');
  // OpenAI terra: 1000 plain x 1000 + 4000 cached x 50 + 3000 30m-writes x 1250 + 4000 12h-writes x 2500 + 100 out x 5000.
  const terra = priceRequest(prices.table, 'gpt-6.1-terra', tokens({ input_plain: 1000, input_cache_hit: 4000, input_cache_write_30m: 3000, input_cache_write_12h: 4000, output: 100, input_total: 12000 }), { priced_at: '2026-12-20T00:00:00Z', service_tier: 'default' });
  assert.deepEqual(terra.status === 'priced' && [terra.rate_key, terra.cost_nano], ['standard/short', 1_000_000n + 200_000n + 3_750_000n + 10_000_000n + 500_000n]);
  const long = priceRequest(prices.table, 'gpt-6.1-terra', tokens({ input_plain: 272_001, input_total: 272_001 }), { priced_at: '2026-12-20T00:00:00Z', service_tier: 'default' });
  assert.equal(long.status === 'priced' && long.rate_key, 'standard/long');
  assert.equal(priceRequest(prices.table, 'gpt-6.1-terra', tokens({ output: 1 }), { priced_at: '2026-12-20T00:00:00Z', service_tier: 'priority' }).status, 'price_unresolved');
  assert.equal(priceRequest(prices.table, 'no-such-model', tokens({ output: 1 }), { priced_at: '2026-12-20T00:00:00Z' }).status, 'price_unresolved');
});

function chatBody(id: string, usage: object | undefined, created = 1_766_500_800 /* 2025-12-23T14:40Z, a Tuesday off-peak */) {
  return JSON.stringify({ id, object: 'chat.completion', created, model: 'deepseek-flash', system_fingerprint: 'fp_1', choices: [{ index: 0, message: { role: 'assistant', content: 'SECRET-REPLY-TEXT' }, finish_reason: 'stop' }], ...(usage ? { usage } : {}) });
}

test('meter: sent row before, completed row after, whitelisted usage, no bodies or credentials, retries linked, duplicates once', async () => {
  const dir = tmp('meter');
  const ledger = new ShardLedger(dir);
  // Review r6 §2.2: a provider timestamp must lie in the request window; the local clock is pinned next to it.
  const meter = new ProviderMeter(ledger, prices, () => new Date('2025-12-23T14:40:00Z'));
  const replies: Array<{ status: number; bodyText: string } | Error> = [
    { status: 503, bodyText: '{"error":"overloaded"}' },
    { status: 200, bodyText: chatBody('resp-1', { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20, completion_tokens_details: { reasoning_tokens: 2 }, secret_extra: 7 }) },
    { status: 200, bodyText: chatBody('resp-1', { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20, completion_tokens_details: { reasoning_tokens: 2 } }) },
    { status: 200, bodyText: chatBody('resp-2', undefined) },
    { status: 200, bodyText: chatBody('resp-3', { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 3 }).slice(0, 40) }
  ];
  process.env.WM_ABLATION_TEST_KEY = 'sk-test-SECRET-KEY';
  const transport: Transport = async () => { const next = replies.shift()!; if (next instanceof Error) throw next; return next; };
  const provider = new OpenAIChatProvider({ model: 'deepseek-flash', transport });
  const request = { system: 'sys', transcript: [{ role: 'user' as const, content: 'SECRET-PROMPT-TEXT' }], tools: [], sampling: {} };
  const ctx = { attempt_id: 'att-1', cell: 'cell-1', turn: 1 };
  const first = await meter.sendWithRetry(provider, request, ctx, { maxRetries: 2, backoffMs: [0] }, AbortSignal.timeout(5000));
  assert.equal(first.requests, 2);
  await meter.send(provider, request, { ...ctx, turn: 2, retry: 0, parent: null }, AbortSignal.timeout(5000));
  await meter.send(provider, request, { ...ctx, turn: 3, retry: 0, parent: null }, AbortSignal.timeout(5000));
  await assert.rejects(meter.sendWithRetry(provider, request, { ...ctx, turn: 4 }, { maxRetries: 0, backoffMs: [0] }, AbortSignal.timeout(5000)), (err: ProviderError) => err.kind === 'stream_cut');
  ledger.close();
  const rows = readRows<RequestRow>(ledgerPath(dir, 'requests')).rows;
  const sent = rows.filter(r => r.phase === 'sent'), done = rows.filter((r): r is CompletedRow => r.phase === 'completed');
  assert.equal(sent.length, 5);
  assert.equal(done.length, 5);
  assert.deepEqual(rows.map(r => r.phase), ['sent', 'completed', 'sent', 'completed', 'sent', 'completed', 'sent', 'completed', 'sent', 'completed']);
  assert.equal(sent[1].parent_request_id, sent[0].request_id, 'the retry links to the failed request');
  assert.equal(sent[1].retry, 1);
  assert.deepEqual([done[0].outcome, done[0].http_status, done[0].usage_missing], ['http', 503, true]);
  assert.deepEqual(done[1].usage, { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20, 'completion_tokens_details.reasoning_tokens': 2 });
  assert.deepEqual([done[1].cost_status, done[1].cost_nano, done[1].rate_key, done[1].priced_at_source], ['priced', String(10 * 3 + 20 * 150 + 5 * 600), 'off-peak', 'provider']);
  const facts = billingFacts([{ shard: 'w0', rows }], prices.table);
  assert.deepEqual(facts.transmissions.map(f => f.state), ['usage_missing', 'priced', 'priced', 'usage_missing', 'usage_missing']);
  const resp1 = facts.events.find(e => e.event.endsWith('\0resp-1'))!;
  // Review r7 §2.3 (stricter than r6): one billing event, but without settlement evidence nobody knows it was billed
  // once, so it is pending (a gap), never priced from one member chosen by local id.
  assert.deepEqual([resp1.state, resp1.members.length, resp1.cost], ['attribution_pending', 2, null], 'same provider response id, same usage, one attempt: one billing event, not priced without settlement evidence');
  const conflicting = rows.map(r => r.phase === 'completed' && r.request_id === done[2].request_id ? { ...r, usage: { ...r.usage, completion_tokens: 6, total_tokens: 36 } } : r);
  const parked = billingFacts([{ shard: 'w0', rows: conflicting }], prices.table).events.find(e => e.event.endsWith('\0resp-1'))!;
  assert.deepEqual([parked.state, parked.cost], ['conflict', null], 'the same response id with other usage is parked, not priced');
  assert.deepEqual([done[3].usage_missing, done[3].cost_status, done[3].cost_nano], [true, 'usage_missing', null]);
  assert.deepEqual([done[4].outcome, done[4].usage_missing], ['stream_cut', true]);
  const text = readFileSync(ledgerPath(dir, 'requests'), 'utf8');
  for (const secret of ['SECRET-PROMPT-TEXT', 'SECRET-REPLY-TEXT', 'sk-test-SECRET-KEY', 'secret_extra', 'overloaded']) assert.ok(!text.includes(secret), `${secret} must not be in the ledger`);
  delete process.env.WM_ABLATION_TEST_KEY;
});
