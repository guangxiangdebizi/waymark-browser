import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cellKey, cellsForWorker, expandPlan, loadPlan, parseCellKey, pendingCells, seededRandom, validatePlanConfig, writePlan, type PlanConfig } from '../plan.js';

const synthetic = (seed: string): PlanConfig => ({
  study: 'wm-146', release: 'webarena-synthetic', benchmark: 'webarena',
  tasks: Array.from({ length: 812 }, (_, i) => ({ id: String(i) })),
  arms: ['R', 'L0', 'L1', 'D', 'L2', 'L3'], reps: 3, models: ['deepseek-flash', 'gpt-6.1-terra'], seed
});

test('812 tasks x 6 arms x 3 reps x 2 models expands to 29,232 unique cells, reproducibly from the seed', () => {
  const first = expandPlan(synthetic('paper-seed-1'));
  assert.equal(first.length, 29_232);
  assert.equal(new Set(first.map(cell => cell.key)).size, 29_232);
  assert.deepEqual(first.map(cell => cell.order), first.map((_, i) => i));
  const again = expandPlan(synthetic('paper-seed-1'));
  assert.deepEqual(again.map(cell => cell.key), first.map(cell => cell.key), 'same seed, same order');
  const other = expandPlan(synthetic('paper-seed-2'));
  assert.notDeepEqual(other.map(cell => cell.key), first.map(cell => cell.key), 'another seed, another order');
  assert.deepEqual(new Set(other.map(cell => cell.key)), new Set(first.map(cell => cell.key)), 'but the same cells');
});

test('block randomisation: each task x seed x rep x model block holds every arm once, contiguously, in seeded order', () => {
  const cells = expandPlan(synthetic('blocks'));
  const orders = new Set<string>();
  for (let i = 0; i < cells.length; i += 6) {
    const block = cells.slice(i, i + 6);
    assert.equal(new Set(block.map(cell => cell.block)).size, 1);
    assert.deepEqual([...block.map(cell => cell.coords.arm)].sort(), ['D', 'L0', 'L1', 'L2', 'L3', 'R']);
    orders.add(block.map(cell => cell.coords.arm).join());
  }
  assert.ok(orders.size > 100, `arm order varies between blocks (${orders.size} distinct orders)`);
  const tasksInOrder = cells.filter((_, i) => i % 6 === 0).slice(0, 20).map(cell => Number(cell.coords.task_id));
  assert.notDeepEqual(tasksInOrder, [...tasksInOrder].sort((a, b) => a - b), 'blocks are shuffled too');
});

test('cell keys carry study/release/benchmark/task/seed/rep/model/arm and survive odd characters', () => {
  const coords = { study: 's', release: 'r/1', benchmark: 'fixture', task_id: 'a b/c', seed_position: 2, rep: 1, model: 'scripted:double-submit', arm: 'L2' as const };
  assert.equal(cellKey(coords), 's/r%2F1/fixture/a%20b%2Fc/2/1/scripted%3Adouble-submit/L2');
  assert.deepEqual(parseCellKey(cellKey(coords)), coords);
});

test('seeded random stream is deterministic and roughly uniform', () => {
  const a = seededRandom('x', 'y'), b = seededRandom('x', 'y');
  const draws = Array.from({ length: 2000 }, () => a());
  assert.deepEqual(draws.slice(0, 10), Array.from({ length: 10 }, () => b()));
  assert.ok(draws.every(v => v >= 0 && v < 1));
  const mean = draws.reduce((s, v) => s + v, 0) / draws.length;
  assert.ok(Math.abs(mean - 0.5) < 0.03, `mean ${mean}`);
});

test('workers partition the plan; resume runs plan minus sealed', () => {
  const cells = expandPlan({ ...synthetic('w'), tasks: synthetic('w').tasks.slice(0, 10) });
  const shards = [0, 1, 2].map(w => cellsForWorker(cells, 3, w));
  assert.equal(shards.reduce((n, s) => n + s.length, 0), cells.length);
  assert.equal(new Set(shards.flat().map(c => c.key)).size, cells.length);
  const sealed = new Set(shards[0].slice(0, 5).map(c => c.key));
  assert.deepEqual(pendingCells(shards[0], sealed).map(c => c.key), shards[0].slice(5).map(c => c.key));
  assert.throws(() => cellsForWorker(cells, 3, 3));
});

test('plan validation and write-once plan files that must reproduce from their own config', () => {
  assert.ok(validatePlanConfig({ ...synthetic('v'), arms: ['L0', 'L0'] }).some(p => p.includes('not unique')));
  assert.ok(validatePlanConfig({ ...synthetic('v'), arms: ['Lx' as never] }).some(p => p.includes('Unknown arm')));
  assert.ok(validatePlanConfig({ ...synthetic('v'), reps: 0 }).length > 0);
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-plan-'));
  const cfg = { ...synthetic('files'), tasks: synthetic('files').tasks.slice(0, 4) };
  const file = writePlan(dir, cfg);
  assert.equal(file.count, 4 * 6 * 3 * 2);
  assert.equal(loadPlan(dir).cells.length, file.count);
  assert.throws(() => writePlan(dir, cfg), /written once/);
  const tampered = readFileSync(join(dir, 'plan.jsonl'), 'utf8').replace('"rep":0', '"rep":9');
  writeFileSync(join(dir, 'plan.jsonl'), tampered);
  assert.throws(() => loadPlan(dir), /does not match/);
});
