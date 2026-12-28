import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AttemptRow } from '../attempts.js';
import { acquireShard, createOnce, heldLocks } from '../claims.js';
import { loadRunConfig, validateRunConfig, type RunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { writePlan, type PlanConfig } from '../plan.js';
import { runWorker } from '../session.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Review r6 §2.1 (一格一次) and the configuration rows of §2.4: creating a lock and publishing its holder is one step,
 * a takeover compares and increments the epoch in that step, an unreadable lock is never taken over, only the current
 * epoch sends, writes and seals, and the first start fixes plan, sharding and settings together. Barriers are inserted
 * at: double first start of one shard, an empty lock, an old lease that comes back, two sessions grabbing the same dead
 * lock, and two first starts with conflicting settings. Configuration typos and plan/provider gaps start nothing.
 */

const repo = join(import.meta.dirname, '../../..');
const prices = join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json');
const realPrices = join(repo, 'benchmarks', 'ablation', 'prices', '2026-12-20.json');
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `wm-abl-r6-claims-${name}-`));

function simRun(name: string, plan: Partial<PlanConfig> = {}) {
  const dir = tmp(name), runDir = join(dir, 'run');
  writePlan(runDir, { study: 'r6-claims', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }], arms: ['L0'], reps: 1, models: ['scripted'], seed: name, ...plan });
  const config = { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices } as unknown as RunConfig;
  return { dir, runDir, config };
}

const rowsOf = <T>(runDir: string, worker: number, file: 'attempts' | 'requests') => readRows<T>(ledgerPath(shardDir(runDir, worker), file)).rows;
const committedPerCell = (runDir: string, worker = 0) => {
  const path = join(shardDir(runDir, worker), 'env', 'journal.jsonl');
  const counts = new Map<string, number>(), owners = new Map<string, string>();
  for (const row of readRows<{ type: string; lease_id: string; status?: string; owner?: { cell: string } }>(path).rows) {
    if (row.type === 'lease') owners.set(row.lease_id, row.owner!.cell);
    if (row.type === 'receipt' && row.status === 'committed') counts.set(owners.get(row.lease_id)!, (counts.get(owners.get(row.lease_id)!) ?? 0) + 1);
  }
  return counts;
};

test('review r6 §2.1 interleaved: a second session entering between "create the lock" and "publish the holder" cannot also take the shard', () => {
  const { runDir } = simRun('interleaved');
  let inner: ReturnType<typeof acquireShard> | undefined;
  assert.throws(() => acquireShard(runDir, 0, 'A', { hooks: { beforePublish: () => { inner = acquireShard(runDir, 0, 'B'); } } }), /took epoch 1 first/);
  assert.equal(inner?.session_id, 'B', 'B, which published first, holds the shard');
  assert.doesNotThrow(() => inner!.fence('test'));
  assert.ok(readdirSync(join(runDir, 'locks', 'w0')).every(name => !name.endsWith('.tmp')), 'no temporary file is left behind');
});

test('review r6 §2.1 interleaved (whole sessions): two sessions of one shard started together run each cell once and commit once', async () => {
  const { runDir, config } = simRun('interleaved-run');
  const results = await Promise.allSettled([runWorker(runDir, config, { worker: 0, workers: 1 }), runWorker(runDir, config, { worker: 0, workers: 1 })]);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  const started = rowsOf<AttemptRow>(runDir, 0, 'attempts').filter(r => r.type === 'attempt_started');
  assert.equal(started.length, 2, 'one attempt per cell');
  assert.deepEqual([...committedPerCell(runDir).values()], [1, 1], 'one committed write per cell');
});

test('review r6 §2.1 empty lock: a lock record that cannot be read is never taken over', async () => {
  const { runDir, config } = simRun('empty-lock');
  mkdirSync(join(runDir, 'locks', 'w0'), { recursive: true });
  writeFileSync(join(runDir, 'locks', 'w0', 'epoch-000001.json'), '');
  assert.throws(() => acquireShard(runDir, 0, 'B', { alive: () => false }), /not a complete record/);
  await assert.rejects(runWorker(runDir, config, { worker: 0, workers: 1 }), /not a complete record/);
  assert.equal(existsSync(shardDir(runDir, 0)), false, 'nothing was started');
});

test('review r6 §2.1 concurrent grab of an old lock: two sessions taking over the same dead epoch, one wins', () => {
  const { runDir } = simRun('grab');
  createOnce(join(runDir, 'locks', 'w0', 'epoch-000001.json'), JSON.stringify({ worker: 0, session_id: 'dead', epoch: 1, pid: 2 ** 22 + 7, host: 'x', at: 'then', took_over: null }));
  const dead = () => false;
  let inner: ReturnType<typeof acquireShard> | undefined;
  assert.throws(() => acquireShard(runDir, 0, 'A', { alive: dead, hooks: { beforePublish: () => { inner = acquireShard(runDir, 0, 'B', { alive: dead }); } } }), /took epoch 2 first|held by host/);
  // The dead holder's host differs from this one: a foreign host is never taken over, whoever asks.
  assert.equal(inner, undefined);
  const { runDir: local } = simRun('grab-local');
  const old = acquireShard(local, 0, 'old');
  let winner: ReturnType<typeof acquireShard> | undefined;
  assert.throws(() => acquireShard(local, 0, 'A', { alive: dead, hooks: { beforePublish: () => { winner = acquireShard(local, 0, 'B', { alive: dead }); } } }), /took epoch 2 first/);
  assert.deepEqual([winner?.session_id, winner?.epoch], ['B', 2]);
  assert.throws(() => old.fence('send'), /no longer current/, 'the old epoch is fenced off');
});

test('review r6 §2.1 revived old lease: a session that lost its epoch sends, writes and seals nothing more', async () => {
  const { runDir, config } = simRun('revived');
  let takeover: Promise<unknown> | undefined;
  const first = runWorker(runDir, config, {
    worker: 0, workers: 1,
    hooks: { afterAttemptStarted: async () => { takeover ??= runWorker(runDir, config, { worker: 0, workers: 1, registry: { alive: () => false } }); await takeover; } }
  });
  await assert.rejects(first, /no longer current/);
  const report = await takeover as { sealed: number };
  assert.equal(report.sealed, 2, 'the new epoch ran every cell');
  const attempts = rowsOf<AttemptRow & { session_id?: string; epoch?: number }>(runDir, 0, 'attempts');
  const oldAttempts = attempts.filter(r => r.type === 'attempt_started' && r.epoch === 1).map(r => r.attempt_id);
  assert.equal(oldAttempts.length, 1, 'the old session started one attempt before it lost the shard');
  assert.deepEqual(rowsOf<{ attempt_id: string }>(runDir, 0, 'requests').filter(r => oldAttempts.includes(r.attempt_id)), [], 'and sent nothing for it');
  assert.ok(attempts.some(r => r.type === 'attempt_quarantined' && r.attempt_id === oldAttempts[0]), 'the new epoch quarantined it');
  assert.deepEqual([...committedPerCell(runDir).values()].sort(), [1, 1]);
  assert.deepEqual(heldLocks(runDir), []);
  assert.deepEqual(verifyLedger(runDir, 'publishable').problems, []);
});

test('review r6 §2.1 double first start with conflicting settings: only one configuration ever pays', async () => {
  const { runDir, config } = simRun('conflict');
  const other = { ...config, limits: { maxTurns: 1, maxToolCalls: 60, maxMicroActions: 80, timeBudgetMs: 300_000 } } as RunConfig;
  let arrived = 0, open!: () => void;
  const barrier = new Promise<void>(resolve => { open = resolve; });
  const beforeFreeze = async () => { if (++arrived === 2) open(); await barrier; };
  const results = await Promise.allSettled([runWorker(runDir, config, { worker: 0, workers: 2, hooks: { beforeFreeze } }), runWorker(runDir, other, { worker: 1, workers: 2, hooks: { beforeFreeze } })]);
  const refused = results.findIndex(r => r.status === 'rejected');
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.match(String((results[refused] as PromiseRejectedResult).reason), /settings differ|differ from this run's frozen record/);
  assert.deepEqual(rowsOf(runDir, refused, 'requests'), [], 'the refused configuration sent nothing');
  assert.deepEqual(rowsOf(runDir, refused, 'attempts'), [], 'and started nothing');
});

test('review r6 §2.4 typo-executor: a value outside the closed list starts nothing (no fallback to "sim")', async () => {
  const { dir, runDir } = simRun('typo');
  writeFileSync(join(dir, 'typo.json'), JSON.stringify({ executor: 'browsre', providers: { scripted: { kind: 'scripted' } }, prices }));
  assert.throws(() => loadRunConfig(join(dir, 'typo.json')), /executor must be one of/);
  for (const bad of [{ executor: 'browsre' }, { adapter: 'fixtures' }, { wait_policy: { pacing: 'waymark-default' } }, { limits: { maxTurn: 3 } }, { providers: { scripted: { kind: 'scripted', scenario: 'corect' } } }, { extra: 1 }]) {
    assert.throws(() => validateRunConfig({ providers: { scripted: { kind: 'scripted' } }, prices, ...bad }), /Invalid run config/, JSON.stringify(bad));
    await assert.rejects(runWorker(runDir, { providers: { scripted: { kind: 'scripted' } }, prices, ...bad } as unknown as RunConfig, { worker: 0, workers: 1 }), /Invalid run config/);
  }
  assert.equal(existsSync(join(runDir, 'shards')), false, 'no shard, no request, no attempt');
});

test('review r6 §2.4 absent-provider and binding: plan, providers and prices must cover each other before anything is sent', async () => {
  const missing = simRun('absent', { models: ['scripted', 'm2'] });
  await assert.rejects(runWorker(missing.runDir, missing.config, { worker: 0, workers: 1 }), /plan model "m2" has no provider/);
  assert.equal(existsSync(join(missing.runDir, 'shards')), false);
  const extra = simRun('extra');
  await assert.rejects(runWorker(extra.runDir, { ...extra.config, providers: { scripted: { kind: 'scripted' }, typo: { kind: 'scripted' } } } as RunConfig, { worker: 0, workers: 1 }), /provider "typo" is not a model of the plan/);
  const bound = simRun('binding', { models: ['terra'] });
  const chatAsTerra = { executor: 'browser', providers: { terra: { kind: 'openai-chat', model: 'gpt-6.1-terra' } }, prices: realPrices } as unknown as RunConfig;
  await assert.rejects(runWorker(bound.runDir, chatAsTerra, { worker: 0, workers: 1 }), /openai-chat is bound to price product "deepseek"/);
  assert.equal(existsSync(join(bound.runDir, 'shards')), false);
});
