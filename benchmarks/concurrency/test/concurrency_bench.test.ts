import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { CellResult } from '../cell.js';
import { compare, RecordSite } from '../faults.js';
import { ledgerBytes, seedLedger } from '../ledger.js';
import { BenchSite } from '../load.js';
import { gapAfter, longRunReport, type Sample } from '../longrun.js';
import { summary } from '../matrix.js';
import { arrivals, planMatrix } from '../plan.js';
import { processTree } from '../processes.js';
import { enough, growth, quantile, showQuantile, spread, type Observation } from '../stats.js';

const took = (n: number, ms: (i: number) => number = i => i + 1): Observation[] => Array.from({ length: n }, (_, i) => ({ ms: ms(i) }));

test('a quantile is given only with ten observations beyond it', () => {
  assert.deepEqual([enough(19, 0.5), enough(20, 0.5), enough(99, 0.9), enough(100, 0.9), enough(999, 0.99), enough(1000, 0.99)], [false, true, false, true, false, true]);
  assert.deepEqual(quantile(took(100), 0.9), { ms: 90 });
  assert.deepEqual(quantile(took(100), 0.99), { missing: '100 of 1000 observations' });
  assert.equal(showQuantile(quantile(took(100), 0.99)), 'n/a (100 of 1000 observations)');
  assert.deepEqual(quantile([], 0.5), { missing: '0 of 20 observations' });
});

test('what was cut off is no time of its own: a quantile that falls on it is a lower bound', () => {
  const list: Observation[] = [...took(95), ...Array.from({ length: 5 }, () => ({ ms: 60_000, cut: true }))];
  assert.deepEqual(quantile(list, 0.9), { ms: 90 }, 'fewer than a tenth were cut off, so P90 is known');
  const more: Observation[] = [...took(80), ...Array.from({ length: 20 }, () => ({ ms: 60_000, cut: true }))];
  assert.deepEqual(quantile(more, 0.9), { ms: 60_000, atLeast: true });
  assert.equal(showQuantile(quantile(more, 0.9)), '≥ 60000');
  assert.deepEqual([spread(more).n, spread(more).cut], [100, 20]);
  // One that was cut off early may have been the longest of all.
  assert.deepEqual(quantile([...took(99), { ms: 5, cut: true }], 0.9), { ms: 89, atLeast: true });
});

test('growth: a steady rise is found, and one peak does not make one', () => {
  const steady = growth(Array.from({ length: 10 }, (_, i) => ({ hours: i, value: 500 + 3 * i })));
  assert.ok(!('missing' in steady) && Math.abs(steady.leastSquares - 3) < 1e-9 && Math.abs(steady.medianSlope - 3) < 1e-9);
  const peak = growth(Array.from({ length: 10 }, (_, i) => ({ hours: i, value: i === 9 ? 2000 : 500 })));
  assert.ok(!('missing' in peak) && peak.medianSlope === 0 && peak.leastSquares > 50);
  assert.deepEqual(growth([{ hours: 0, value: 1 }]), { missing: '1 of 6 samples' });
});

test('the matrix has every cell once per repetition, in an order of its own each time and the same for a seed', () => {
  const opts = { engines: ['electron', 'chrome'], agents: [1, 10, 30], ledgers: [0, 100], loads: ['mixed', 'all-write'], arrivals: ['closed', 'open'], repetitions: 3, seed: 's' }, cells = planMatrix(opts);
  assert.equal(cells.length, 48 * 3);
  assert.equal(new Set(cells.map(cell => cell.id)).size, cells.length);
  const names = (from: number) => cells.slice(from, from + 48).map(cell => cell.id.replace(/-r\d$/, ''));
  assert.deepEqual([...names(0)].sort(), [...names(48)].sort());
  assert.notDeepEqual(names(0), names(48));
  assert.deepEqual(planMatrix(opts), cells);
});

test('turns are due at random times that do not wait for one another', () => {
  const due = arrivals('s', 1000, 1_000_000);
  assert.ok(due.length > 900 && due.length < 1100, String(due.length));
  assert.ok(due.every((at, i) => !i || at >= due[i - 1]) && due.at(-1)! < 1_000_000);
  assert.deepEqual(arrivals('s', 1000, 5000), due.filter(at => at < 5000));
});

test('the ledger has the real size asked for, in lines that can be read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-seed-test-'));
  try {
    const bytes = await seedLedger(join(dir, 'audit'), join(dir, 'tasks'), 2);
    assert.ok(bytes >= 2 * 1024 ** 2 && bytes < 2.01 * 1024 ** 2, String(bytes));
    assert.equal(ledgerBytes(join(dir, 'audit')), bytes);
    const lines = readFileSync(join(dir, 'audit', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(lines.every((line, i) => line.sequence === i + 1 && Date.parse(line.timestamp) < Date.now()));
    assert.equal(readdirSync(join(dir, 'tasks')).length, 500);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a text in the page of another agent is a stray', () => {
  const site = new BenchSite();
  site.typed.push({ page: 'agent-1', text: 'a1 t0' }, { page: 'agent-11', text: 'a1 t1' }, { page: 'agent-2', text: 'a2' });
  assert.equal(site.strays(), 1);
});

test('records: lost, saved twice, and saved without the agent knowing', async () => {
  assert.deepEqual(compare(['a', 'b', 'c'], new Map([['a', 1], ['b', 2], ['d', 1]])), { believed: 3, saved: 3, lost: ['c'], duplicated: ['b'], unnoticed: ['d'] });
  const site = new RecordSite();
  await site.open();
  const { port } = site, post = () => fetch(`http://127.0.0.1:${port}/a0-1`, { method: 'POST', body: 'remark=x' }).then(reply => reply.text());
  assert.match(await post(), /is saved/); await post();
  await site.close();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/a0-1`));
  await site.open();
  assert.equal(site.port, port, 'back at the same address');
  assert.equal(site.saved.get('a0-1'), 2);
  await site.close();
});

const sample = (over: Partial<Sample>): Sample => ({ at: '', hours: 0, segment: 1, stepsPerMinute: 100, failed: 0, failures: {}, attempts: 10, right: 10, strays: 0, privateMb: 1000, handles: 5000, processes: 20, ledgerMiB: 100, breakers: {}, ...over });
test('a long run: gaps have a reason, and growth is not drawn through a new start', () => {
  const state = { aliveAt: '2026-12-23T10:00:00.000Z', segment: 2 };
  assert.deepEqual(gapAfter({ ...state, stopped: 'stopped by SIGINT' }, new Date('2026-12-23T10:30:00.000Z')), { from: state.aliveAt, to: '2026-12-23T10:30:00.000Z', minutes: 30, reason: 'stopped by SIGINT', segment: 2 });
  const gap = gapAfter(state, new Date('2026-12-23T11:00:00.000Z'));
  assert.match(gap.reason, /without a word/);
  const samples = [...Array.from({ length: 8 }, (_, i) => sample({ hours: i, privateMb: 1000 + 2 * i })), ...Array.from({ length: 3 }, (_, i) => sample({ hours: 8 + i, segment: 2, privateMb: 400, failed: 1, failures: { TIMEOUT: 1 } }))];
  const text = longRunReport({ manifest: {}, hours: 72, engine: 'server', agents: 30, workedMs: 11 * 3_600_000 }, samples, [gap]);
  assert.match(text, /Private memory of Waymark and its browser: 2\.00 MB an hour \(least squares 2\.00, 8 samples over 7\.0 h\)/);
  assert.match(text, /11\.0 of 72 hours worked so far, 11 samples, 1 interruptions/);
  assert.match(text, /Failed turns: 3 \(TIMEOUT ×3\)/);
  assert.match(text, /\| 60 \| the sampler ended without a word/);
});

test('the summary counts failed runs and shows no quantile that cannot be known', () => {
  const [cell] = planMatrix({ engines: ['server'], agents: [3], ledgers: [0], loads: ['mixed'], arrivals: ['closed'], repetitions: 1, seed: 's' });
  const good: CellResult = { cell, startedAt: '', ok: true, stepsPerMinute: 120, attempts: 5, right: 5, strays: 0, loopDelayMs: { resolutionMs: 10, samples: 500, p50: 1, p90: 4, max: 9 }, turnMs: spread(took(30)), laneWaitMs: spread([]) };
  const text = summary({}, [good, { cell: { ...cell, id: 'x', repetition: 2 }, startedAt: '', ok: false, error: 'no start\nstack' }], 2);
  assert.match(text, /\| server \| 3 \| 0 \| mixed \| closed \| 1\/2 \| 120 \| 5\/5 \| 0 \| 4\.0 \| n\/a \| 15 \| n\/a \(30 of 100 observations\)/);
  assert.match(text, /## Runs that failed\n\n- x: no start\n/);
});

test('this process and its children are found', { skip: process.platform === 'darwin' }, async () => {
  const used = await processTree(process.pid);
  assert.ok(used && used.pids.includes(process.pid) && used.privateMb > 10 && used.handles > 0, JSON.stringify(used));
  assert.equal(await processTree(2 ** 30), undefined);
});
