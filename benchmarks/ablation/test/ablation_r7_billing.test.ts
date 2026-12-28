import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { billingFacts } from '../costs.js';
import type { RunConfig } from '../config.js';
import { ShardLedger } from '../ledger.js';
import type { CompletedRow, RequestRow, SentRow } from '../meter.js';
import { writePlan } from '../plan.js';
import { loadPriceTable, type PriceTable } from '../prices.js';
import { recount } from '../recount.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Review r7 §2.3 (读取重验和独立复算：对同一个错误规则达成一致): two implementations that key billing events on the
 * same thing agree on the same wrong price. Probes: one response id over two rate tiers (and local ids relabelled or
 * reordered), a forged not_sent, a derived column that disagrees with its usage, a merge without settlement evidence,
 * and a price table swapped between the first read and the freeze. Each was red on d437292.
 */

const root = join(import.meta.dirname, '..');
const real = loadPriceTable(join(root, 'prices', '2026-12-20.json')).table;
const scriptedPrices = join(root, 'prices', 'scripted-test.json');
const withCalendar = (): PriceTable => { const t = structuredClone(real); t.models['deepseek-flash'].time_window!.calendars!.cn_public_holidays = { years_covered: [2026, 2027], dates: [] }; return t; };
const USAGE = { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90 };

function transmission(id: string, at: [string, string], extra: Partial<CompletedRow> = {}): RequestRow[] {
  const sent: SentRow = { phase: 'sent', request_id: id, parent_request_id: null, attempt_id: 'att-1', cell: 'cell-1', turn: 1, retry: 0, provider: 'openai-chat', synthetic: false, model_requested: 'deepseek-flash', sent_at: at[0], request_bytes: 1, request_sha256: 'x' };
  const done: CompletedRow = {
    phase: 'completed', request_id: id, attempt_id: 'att-1', cell: 'cell-1', received_at: at[1], duration_ms: 1, outcome: 'ok', http_status: 200, error: null, retryable: null, late: false,
    response_bytes: 1, response_sha256: `body-${id}`, response_id: 'resp-same', model_reported: 'deepseek-flash', system_fingerprint: null, service_tier: null, provider_created_at: null,
    finish: 'stop', finish_detail: 'stop', tool_calls: 0, dropped_tool_calls: 0, usage: USAGE, usage_bad: [], usage_missing: false, usage_notes: [], tokens: null, reasoning_tokens: null,
    cost_status: 'priced', cost_nano: '15330', currency: 'USD', rate_key: 'off-peak', price_table: 'x', priced_at: null, priced_at_source: 'request_window', price_note: null, ...extra
  };
  return [sent, done];
}

test('review r7 §2.3 cross-tier same event: one response id over two rate tiers gives the same answer whatever the local ids or order', () => {
  // Monday 2026-12-21: 00:59:59 is off-peak, 01:00:01 peak; no provider time; usage equal.
  const offPeak: [string, string] = ['2026-12-21T00:59:58.000Z', '2026-12-21T00:59:59.000Z'], peak: [string, string] = ['2026-12-21T01:00:00.000Z', '2026-12-21T01:00:01.000Z'];
  const answers = new Set<string>();
  for (const table of [real, withCalendar()]) {
    for (const [low, high] of [['a', 'b'], ['b', 'a']]) {
      const rows = [...transmission(low, offPeak), ...transmission(high, peak)];
      for (const order of [rows, [...rows.slice(2), ...rows.slice(0, 2)]]) {
        const facts = billingFacts([{ shard: 'w0', rows: order }], table), second = recount([{ shard: 'w0', rows: order }], table);
        const [e] = facts.events, r = second.events.get(e.event)!;
        assert.deepEqual([r.state, r.cost], [e.state, e.cost], 'the two implementations disagree');
        answers.add(`${e.state}:${e.cost}`);
      }
    }
  }
  assert.deepEqual([...answers], ['attribution_pending:null'], `d437292 priced by the smaller local id: ${[...answers].join(', ')}`);
});

test('review r7 §2.3 merge without settlement evidence: two replies with one response id and equal fields are not one priced event', () => {
  const at: [string, string] = ['2026-12-21T12:00:00.000Z', '2026-12-21T12:00:01.000Z'];
  const facts = billingFacts([{ shard: 'w0', rows: [...transmission('a', at), ...transmission('b', at)] }], real);
  assert.deepEqual(facts.events.map(e => [e.state, e.cost, e.members.length]), [['attribution_pending', null, 2]], 'd437292: one event priced once (873,000 merged)');
});

const plan = (name: string) => {
  const runDir = join(mkdtempSync(join(tmpdir(), `wm-abl-r7-billing-${name}-`)), 'run');
  writePlan(runDir, { study: 'r7-billing', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'order-lookup' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: name });
  return runDir;
};
const simConfig = (prices = scriptedPrices) => ({ executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices } as unknown as RunConfig);

/** Runs with the first completed request row changed as it is written (a writer fault before the seal). */
async function withFirstCompleted(runDir: string, change: (row: Record<string, unknown>) => Record<string, unknown>) {
  const write = ShardLedger.prototype.write;
  let done = false;
  ShardLedger.prototype.write = function (this: ShardLedger, file, row, durable) {
    const r = row as Record<string, unknown>;
    if (!done && file === 'requests' && r.phase === 'completed') { done = true; return write.call(this, file, change(r), durable); }
    return write.call(this, file, row, durable);
  };
  try { await runWorker(runDir, simConfig(), { worker: 0, workers: 1 }); } finally { ShardLedger.prototype.write = write; }
}

test('review r7 §2.3 fake not_sent: a reply relabelled not_sent / 0 without transport-side evidence is not free', async () => {
  const runDir = plan('fake-not-sent');
  await withFirstCompleted(runDir, r => ({ ...r, outcome: 'not_sent', cost_status: 'not_sent', cost_nano: '0', currency: null, rate_key: null }));
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false, 'd437292: formal, unit cost 0.000162900 instead of 0.001035900 XTS');
  assert.match([...summary.gate.reasons, ...summary.ledger_problems].join('\n'), /not_sent|unknown/);
});

test('review r7 §2.3 derived column: a token column that its own usage does not give is found', async () => {
  const runDir = plan('derived');
  await withFirstCompleted(runDir, r => ({ ...r, tokens: { ...(r.tokens as object), output: -500 } }));
  assert.equal(summarizeRun(runDir).gate.formal, false, 'd437292: formal with tokens.output = -500');
  assert.match(verifyLedger(runDir, 'publishable').problems.join('\n'), /tokens/);
});

test('review r7 §2.3 price swap before freeze: the table is read once; what was loaded is what is frozen and priced', async () => {
  const runDir = plan('price-swap'), dir = mkdtempSync(join(tmpdir(), 'wm-abl-r7-prices-')), prices = join(dir, 'prices.json');
  copyFileSync(scriptedPrices, prices);
  const original = readFileSync(prices, 'utf8');
  const beforeFreeze = async () => { const t = JSON.parse(original); for (const m of Object.values(t.models) as Array<{ rates: Record<string, Record<string, number>> }>) for (const r of Object.values(m.rates)) r.output = (r.output ?? 0) * 2 + 1; writeFileSync(prices, JSON.stringify(t)); };
  await runWorker(runDir, simConfig(prices), { worker: 0, workers: 1, hooks: { beforeFreeze } });
  assert.equal(readFileSync(join(runDir, 'frozen', 'prices.json'), 'utf8'), original, 'd437292 froze the swapped table, after building the manifest from the first read');
  assert.deepEqual(verifyLedger(runDir, 'publishable').problems, []);
  assert.equal(summarizeRun(runDir).gate.formal, true);
  await assert.rejects(runWorker(runDir, simConfig(prices), { worker: 0, workers: 1 }), /prices|price_table|differ/, 'a later session with the swapped file is refused');
});
