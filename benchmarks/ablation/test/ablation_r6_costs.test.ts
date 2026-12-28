import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { billingFacts, costOf, type CostInput } from '../costs.js';
import { ledgerPath, readRows, shardDir, ShardLedger } from '../ledger.js';
import type { CompletedRow, RequestRow, SentRow } from '../meter.js';
import { writePlan } from '../plan.js';
import { loadPriceTable, type PriceTable } from '../prices.js';
import { recount } from '../recount.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import type { RunConfig } from '../config.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Review r6 §2.2 (费用复算): self-consistent rows are not proof that their inputs are valid or that a billing event has
 * one owner. Probes: write-zero-one-ttl, negative-row, permute, id-collisions, wrong-provider, wide-window. Each is a
 * single fault; each must end unpriced (and the run not formal), and the summary must not depend on shard or row order.
 */

const root = join(import.meta.dirname, '..');
const real = loadPriceTable(join(root, 'prices', '2026-12-20.json')).table;
const scriptedPrices = join(root, 'prices', 'scripted-test.json');
const withCalendar = (): PriceTable => { const t = structuredClone(real); t.models['deepseek-flash'].time_window!.calendars!.cn_public_holidays = { years_covered: [2026, 2027], dates: [] }; return t; };

const terra = (usage: Record<string, number>, extra: Partial<CostInput> = {}): CostInput => ({
  provider: 'openai-responses', model_requested: 'gpt-6.1-terra', model_reported: 'gpt-6.1-terra', sent_at: '2026-12-20T00:00:00Z', received_at: '2026-12-20T00:00:01Z',
  provider_created_at: '2026-12-20T00:00:00Z', service_tier: 'default', usage, ...extra
});
const W = 'input_tokens_details.cache_write_tokens', T30 = 'input_tokens_details.cache_write_tokens_details.ttl_30m_tokens', T12 = 'input_tokens_details.cache_write_tokens_details.ttl_12h_tokens';
const base = { input_tokens: 100, 'input_tokens_details.cached_tokens': 10, output_tokens: 2 };

test('review r6 §2.2 write-zero-one-ttl: a cache-write lifetime that contradicts the write total is not priced', () => {
  const normal = costOf(terra({ ...base, [W]: 0 }), real);
  assert.deepEqual([normal.cost_status, normal.cost_nano], ['priced', '100500'], '90 plain x 1000 + 10 hit x 50 + 2 out x 5000');
  const probe = costOf(terra({ ...base, [W]: 0, [T30]: 20 }), real);
  assert.equal(probe.cost_status, 'usage_invalid', `f023311 priced this at 125,500 nano-USD (20 phantom writes): ${probe.cost_nano}`);
  const cases: Array<[string, Record<string, number>, string]> = [
    ['12h lifetime with zero writes', { ...base, [W]: 0, [T12]: 20 }, 'usage_invalid'],
    ['lifetimes without a write total', { ...base, [T30]: 20, [T12]: 0 }, 'usage_invalid'],
    ['one lifetime larger than the total', { ...base, [W]: 10, [T30]: 20 }, 'usage_invalid'],
    ['positive total, one lifetime missing', { ...base, [W]: 30, [T30]: 20 }, 'usage_incomplete'],
    ['positive total, both lifetimes missing', { ...base, [W]: 30 }, 'usage_incomplete'],
    ['lifetimes swapped but adding up', { ...base, [W]: 30, [T30]: 10, [T12]: 20 }, 'priced'],
    ['lifetimes not adding up', { ...base, [W]: 30, [T30]: 10, [T12]: 10 }, 'usage_invalid'],
    ['writes larger than the input', { ...base, [W]: 95, [T30]: 95, [T12]: 0 }, 'usage_invalid']
  ];
  for (const [name, usage, status] of cases) assert.equal(costOf(terra(usage), real).cost_status, status, name);
  for (const bad of [-1, 1.5, 2 ** 53, Number.NaN]) assert.equal(costOf(terra({ ...base, [W]: bad }), real).cost_status, 'usage_invalid', `write total ${bad}`);
});

test('review r6 §2.2 negative-row: flattened rows are validated again when read; a negative output is never priced', () => {
  const usage = { prompt_tokens: 30, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20, completion_tokens: -100 };
  const row = { provider: 'openai-chat', model_requested: 'deepseek-flash', model_reported: 'deepseek-flash', sent_at: '2026-12-19T02:00:00Z', received_at: '2026-12-19T02:00:01Z', provider_created_at: '2026-12-19T02:00:01Z', service_tier: null, usage };
  const costed = costOf(row, real);
  assert.deepEqual([costed.cost_status, costed.cost_nano], ['usage_invalid', null], 'f023311 gave -46,470 nano-USD');
  for (const usage2 of [{ ...usage, completion_tokens: 5, extra_field: 3 }, { ...usage, completion_tokens: '5' as unknown as number }, { ...usage, completion_tokens: 5.5 }]) assert.equal(costOf({ ...row, usage: usage2 }, real).cost_status, 'usage_invalid', JSON.stringify(usage2));
  assert.equal(costOf({ ...row, usage: { ...usage, completion_tokens: 5 }, usage_bad: ['no.such.path'] }, real).cost_status, 'usage_invalid');
});

test('review r6 §2.2 negative-row (whole run): rows written wrong before the seal give no unit cost and fail verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r6-negative-')), runDir = join(dir, 'run');
  writePlan(runDir, { study: 'r6-costs', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: 'negative' });
  const original = ShardLedger.prototype.write;
  let forged = 0;
  // A writer fault: two completed rows get output -1000 (total and reasoning dropped) and an amount from the same wrong values.
  ShardLedger.prototype.write = function (file, row, durable) {
    const r = row as Record<string, any>;
    if (file === 'requests' && r.phase === 'completed' && r.usage && forged < 2) {
      forged++;
      const usage = { ...r.usage, completion_tokens: -1000 };
      delete usage.total_tokens; delete usage['completion_tokens_details.reasoning_tokens'];
      const nano = usage.prompt_cache_miss_tokens * 1000 + usage.prompt_cache_hit_tokens * 100 + usage.completion_tokens * 2000;
      return original.call(this, file, { ...r, usage, cost_status: 'priced', cost_nano: typeof r.cost_nano === 'string' ? String(nano) : nano, usage_notes: [] }, durable);
    }
    return original.call(this, file, row, durable);
  };
  try { await runWorker(runDir, { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: scriptedPrices } as unknown as RunConfig, { worker: 0, workers: 1 }); } finally { ShardLedger.prototype.write = original; }
  assert.equal(forged, 2);
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false, 'f023311: formal, unit cost -0.003132099 XTS');
  assert.ok(!Object.values(summary.groups[0].unit_cost.strict).some(v => /^-?\d/.test(v)), JSON.stringify(summary.groups[0].unit_cost));
  assert.match(verifyLedger(runDir, 'publishable').problems.join('\n'), /usage_invalid/);
});

/** Two requests (in two shards) that came back with the same provider response id. */
function collision(a: Partial<CompletedRow>, b: Partial<CompletedRow>, attempts: [string, string] = ['att-1', 'att-1']) {
  const sent = (id: string, attempt: string): SentRow => ({ phase: 'sent', request_id: id, parent_request_id: null, attempt_id: attempt, cell: `cell-${attempt}`, turn: 1, retry: 0, provider: 'openai-chat', synthetic: false, model_requested: 'deepseek-flash', sent_at: '2026-12-19T02:00:00Z', request_bytes: 1, request_sha256: 'x' });
  const usage = { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20 };
  const done = (id: string, attempt: string, extra: Partial<CompletedRow>): CompletedRow => ({
    phase: 'completed', request_id: id, attempt_id: attempt, cell: `cell-${attempt}`, received_at: '2026-12-19T02:00:01Z', duration_ms: 1, outcome: 'ok', http_status: 200, error: null, retryable: null, late: false,
    response_bytes: 1, response_sha256: 'y', response_id: 'same-id', model_reported: 'deepseek-flash', system_fingerprint: null, service_tier: null, provider_created_at: '2026-12-19T02:00:01Z',
    finish: 'stop', finish_detail: 'stop', tool_calls: 0, dropped_tool_calls: 0, usage, usage_bad: [], usage_missing: false, usage_notes: [], tokens: null, reasoning_tokens: null,
    cost_status: 'priced', cost_nano: '15330', currency: 'USD', rate_key: 'off-peak', price_table: 'x', priced_at: null, priced_at_source: 'provider', price_note: null, ...extra
  });
  return { A: [sent('r-a', attempts[0]), done('r-a', attempts[0], a)] as RequestRow[], B: [sent('r-b', attempts[1]), done('r-b', attempts[1], b)] as RequestRow[] };
}

const summaryOf = (shards: Array<{ shard: string; rows: RequestRow[] }>, table = real) => {
  const facts = billingFacts(shards, table);
  return facts.events.map(e => [e.state, e.cost, e.allocated?.cell ?? null]);
};

test('review r6 §2.2 permute: one response id with disagreeing fields is a conflict whatever the shard order', () => {
  const { A, B } = collision({}, { model_reported: 'other' });
  const ab = summaryOf([{ shard: 'w0', rows: A }, { shard: 'w1', rows: B }]), ba = summaryOf([{ shard: 'w0', rows: B }, { shard: 'w1', rows: A }]);
  assert.deepEqual(ab, ba, 'f023311: priced 15,330 with A first, price_unresolved with B first');
  assert.deepEqual(ab, [['conflict', null, 'cell-att-1']]);
});

test('review r6 §2.2 id-collisions: the same event in two attempts is attribution_pending, never first come first served, and blocks unit costs', () => {
  const { A, B } = collision({}, {}, ['arm-L0', 'arm-L2']);
  const facts = billingFacts([{ shard: 'w0', rows: [...A, ...B] }], real);
  assert.deepEqual(facts.events.map(e => [e.state, e.allocated]), [['attribution_pending', null]]);
  assert.deepEqual(facts.transmissions.map(t => t.usage), ['valid', 'valid'], 'both transmissions carried valid usage (counted apart from events)');
  const reversed = billingFacts([{ shard: 'w0', rows: [...B, ...A] }], real);
  assert.deepEqual(reversed.events.map(e => [e.state, e.members]), facts.events.map(e => [e.state, e.members]));
  const same = billingFacts([{ shard: 'w0', rows: [...collision({}, {}).A, ...collision({}, {}).B] }], real);
  // Review r7 §2.3 (stricter than r6): one attempt, every field equal: one event, but pending without settlement evidence.
  assert.deepEqual(same.events.map(e => [e.state, e.cost, e.members.length, e.allocated?.cell]), [['attribution_pending', null, 2, 'cell-att-1']], 'one attempt, every field equal: one event, not priced without settlement evidence');
});

test('review r6 §2.2 wrong-provider: Chat usage is never priced against a product its provider kind is not bound to', () => {
  const chatAsTerra = { provider: 'openai-chat', model_requested: 'gpt-6.1-terra', model_reported: 'gpt-6.1-terra', sent_at: '2026-12-20T00:00:00Z', received_at: '2026-12-20T00:00:01Z', provider_created_at: '2026-12-20T00:00:00Z', service_tier: 'default', usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, completion_tokens: 1 } };
  const costed = costOf(chatAsTerra, real);
  assert.equal(costed.cost_status, 'price_unresolved', `f023311 priced this at 105,500 nano-USD: ${costed.cost_nano}`);
  assert.match(costed.price_note ?? '', /bound to price product deepseek/);
});

test('review r6 §2.2 wide-window: a request window whose ends share a rate but whose middle does not is unresolved', () => {
  const usage = { prompt_tokens: 100, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90, completion_tokens: 3 };
  const row = { provider: 'openai-chat', model_requested: 'deepseek-flash', model_reported: 'deepseek-flash', provider_created_at: null, service_tier: null, usage };
  const table = withCalendar();
  const wide = costOf({ ...row, sent_at: '2026-12-21T00:59:00Z', received_at: '2026-12-21T04:01:00Z' }, table);
  assert.equal(wide.cost_status, 'price_unresolved', `f023311 priced Monday 00:59-04:01 off-peak: ${wide.cost_nano}`);
  assert.match(wide.price_note ?? '', /spans rates/);
  const short = costOf({ ...row, sent_at: '2026-12-21T00:10:00Z', received_at: '2026-12-21T00:15:00Z' }, table);
  assert.deepEqual([short.cost_status, short.cost_nano, short.priced_at_source], ['priced', String(10 * 3 + 90 * 150 + 3 * 600), 'request_window'], 'the G2 vector: 15,330 nano-USD off-peak');
  assert.equal(costOf({ ...row, sent_at: '2026-12-21T00:10:00Z', received_at: '2026-12-21T00:05:00Z' }, table).cost_status, 'price_unresolved', 'a window that ends before it starts');
  assert.equal(costOf({ ...row, provider_created_at: '2026-12-21T09:00:00Z', sent_at: '2026-12-21T00:10:00Z', received_at: '2026-12-21T00:15:00Z' }, table).cost_status, 'price_unresolved', 'a provider time far outside the window');
  assert.equal(costOf({ ...row, sent_at: '2026-12-20T00:10:00Z', received_at: '2026-12-21T00:15:00Z' }, table).cost_status, 'price_unresolved', 'a window longer than 24 h');
});

test('review r6 §2.2: the independent recount agrees with the summariser on every probe, and shares no formula with it', () => {
  const rows: RequestRow[] = [];
  const variants: Array<Partial<CompletedRow> & { provider?: string; model?: string; sent_at?: string }> = [
    {}, { usage: { prompt_tokens: 30, completion_tokens: -5 } as never }, { usage: null, usage_missing: true }, { model_reported: 'other' }, { provider_created_at: null },
    { provider_created_at: null, received_at: '2026-12-21T04:01:00Z', sent_at: '2026-12-21T00:59:00Z' }, { provider: 'openai-chat', model: 'gpt-6.1-terra', service_tier: 'default' },
    { provider: 'openai-responses', model: 'gpt-6.1-terra', service_tier: 'default', usage: { input_tokens: 100, 'input_tokens_details.cached_tokens': 10, [W]: 0, [T30]: 20, output_tokens: 2 } },
    { provider: 'openai-responses', model: 'gpt-6.1-terra', service_tier: 'default', usage: { input_tokens: 100, 'input_tokens_details.cached_tokens': 10, [W]: 30, [T30]: 10, [T12]: 20, output_tokens: 2 } },
    { provider: 'openai-responses', model: 'gpt-6.1-terra', service_tier: 'default', usage: { input_tokens: 100, 'input_tokens_details.cached_tokens': 10, [W]: 30, output_tokens: 2 } },
    { outcome: 'not_sent', usage: null }, { usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90, completion_tokens: 3 }, usage_bad: ['total_tokens'] }
  ];
  variants.forEach((v, i) => {
    const { provider = 'openai-chat', model = 'deepseek-flash', sent_at = '2026-12-19T02:00:00Z', ...done } = v;
    const pair = collision(done, {});
    const s = { ...(pair.A[0] as SentRow), request_id: `v${i}`, provider: provider as SentRow['provider'], model_requested: model, sent_at };
    rows.push(s, { ...(pair.A[1] as CompletedRow), request_id: `v${i}`, response_id: `resp-${i}`, model_reported: done.model_reported ?? model, ...done } as RequestRow);
  });
  for (const table of [real, withCalendar()]) {
    const facts = billingFacts([{ shard: 'w0', rows }], table), second = recount([{ shard: 'w0', rows }], table);
    for (const t of facts.transmissions) {
      const r = second.transmissions.get(t.request_id)!;
      assert.deepEqual([r.status, r.cost, r.currency, r.rate_key], [t.state, t.cost, t.currency, t.rate_key], t.request_id);
    }
    assert.ok(facts.transmissions.some(t => t.state === 'priced') && facts.transmissions.some(t => t.state === 'usage_invalid') && facts.transmissions.some(t => t.state === 'price_unresolved') && facts.transmissions.some(t => t.state === 'usage_incomplete'));
  }
  const text = readFileSync(join(root, 'recount.ts'), 'utf8');
  assert.ok(!/from '\.\/(costs|prices|usage|meter)\.js'|from '\.\/providers\//.test(text), 'recount.ts imports the summariser\'s formulas');
});

test('review r6 §2.2: totals do not depend on shard order or row-group order', () => {
  const { A, B } = collision({}, {}, ['att-1', 'att-2']);
  const C = collision({ response_id: 'other-id' }, {}, ['att-3', 'att-3']).A;
  const forms = [[A, B, C], [C, B, A], [B, C, A]].map(order => billingFacts(order.map((rows, i) => ({ shard: `w${i}`, rows })), real));
  const key = (f: ReturnType<typeof billingFacts>) => JSON.stringify(f.events.map(e => [e.event, e.state, String(e.cost), e.allocated]));
  assert.equal(new Set(forms.map(key)).size, 1);
});

test('review r6 §2.2: money is integer arithmetic (decimal rates, bigint sums)', () => {
  const t = structuredClone(real);
  t.models['deepseek-flash'].rates['off-peak'].output = 0.0001;
  assert.throws(() => loadPriceTableFromObject(t), /at most 3 decimals/);
  const big = costOf({ provider: 'openai-chat', model_requested: 'deepseek-flash', model_reported: 'deepseek-flash', sent_at: '2026-12-19T02:00:00Z', received_at: '2026-12-19T02:00:01Z', provider_created_at: '2026-12-19T02:00:01Z', service_tier: null, usage: { prompt_tokens: 2 ** 52, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 2 ** 52, completion_tokens: 2 ** 52 } }, real);
  assert.equal(big.cost_nano, String(2n ** 52n * 150n + 2n ** 52n * 600n), 'exact beyond 2^53');
});

function loadPriceTableFromObject(table: PriceTable) {
  const path = join(mkdtempSync(join(tmpdir(), 'wm-abl-r6-prices-')), 'p.json');
  writeFileSync(path, JSON.stringify(table));
  return loadPriceTable(path);
}

test('review r6 §2.2: a run\'s summary counts transmissions, priced events and allocated events apart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r6-counts-')), runDir = join(dir, 'run');
  writePlan(runDir, { study: 'r6-costs', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: 'counts' });
  await runWorker(runDir, { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: scriptedPrices } as unknown as RunConfig, { worker: 0, workers: 1 });
  const g = summarizeRun(runDir).groups[0];
  assert.deepEqual(g.coverage, { transmissions: 2, usage_received: 2, usage_valid: 2, events: 2, events_priced: 2, events_allocated: 2 });
  const rows = readRows<RequestRow>(ledgerPath(shardDir(runDir, 0), 'requests')).rows;
  assert.ok(rows.every(r => r.phase !== 'completed' || typeof r.cost_nano === 'string'), 'amounts are decimal integer strings in the ledger');
});
