import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FixtureAdapter } from '../adapters/fixtureForm.js';
import type { LeaseRequest } from '../adapters/types.js';
import { runAgent, type AgentDeps } from '../agent.js';
import { armById } from '../arms.js';
import type { ToolBackend } from '../backend.js';
import { authorityDir, parkOpenEffects } from '../authority.js';
import { acquireShard, recordHandover, StaleEpochError } from '../claims.js';
import type { RunConfig } from '../config.js';
import { Faults } from '../faults.js';
import { ledgerPath, readRows, shardDir, ShardLedger } from '../ledger.js';
import { LibraryView, type ScriptStep } from '../library.js';
import { ProviderMeter } from '../meter.js';
import { writePlan } from '../plan.js';
import { loadPriceTable } from '../prices.js';
import { ScriptedProvider, type ScriptedDecision } from '../providers/scripted.js';
import { runWorker } from '../session.js';
import { Deadline } from '../stepRunner.js';
import { summarizeRun } from '../summarize.js';
import { recorder, recordingBackend } from './ablation_support.js';

/**
 * Review r7 §2.1 (代次围栏：文件归属不等于提交权), §2.4 (同一节点换对象) and §2.5 (同名防重，不是写入防重). One
 * authority decides "may this effect happen now" at the point of sending and of committing: epoch, operation key,
 * object. Every test here was red on d437292 (see the commit message for how each failed there); they use only
 * interfaces that existed on d437292, so the same file runs against both commits.
 */

const repo = join(import.meta.dirname, '../../..');
const prices = join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json');
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `wm-abl-r7-effects-${name}-`));

function simRun(name: string, tasks = ['contact-edit']) {
  const runDir = join(tmp(name), 'run');
  writePlan(runDir, { study: 'r7-effects', release: 'fixture-1', benchmark: 'fixture', tasks: tasks.map(id => ({ id })), arms: ['L0'], reps: 1, models: ['scripted'], seed: name });
  return { runDir, config: { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices } as unknown as RunConfig };
}

const rowsOf = <T = Record<string, unknown>>(runDir: string, file: 'attempts' | 'requests' | 'actions') => readRows<T>(ledgerPath(shardDir(runDir, 0), file)).rows;
const owner = (attempt_id: string) => ({ run_id: 'r', cell: `cell-${attempt_id}`, attempt_id, worker: 0, session_id: 's', epoch: 1 });

async function opened(adapter: FixtureAdapter, attempt_id: string, extra: Partial<LeaseRequest> = {}) {
  const lease = await adapter.lease({ owner: owner(attempt_id), task_id: 'contact-edit', seed_position: 0, fence: () => undefined, ...extra });
  await lease.restore();
  const { issue } = await lease.prepare();
  const start = new URL(issue.startUrl), entry = `${start.origin}${start.pathname.split('/').slice(0, 3).join('/')}`;
  return { lease, issue, entry };
}

const post = (url: string, body: object, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
/** The form token the edit page of a contact carries (empty on d437292, which had none). */
const tokenOf = async (entry: string, id: string, attempt = 'A') => /name="form_token" value="([^"]+)"/.exec(await (await fetch(`${entry}/contacts/${id}/edit`, { headers: { 'x-wm-attempt': attempt } })).text())?.[1] ?? '';
const PORTO = { phone: '+351 912 000 431', email: 'l.ortiz@example.test' };
const tags = (op: string, attempt = 'A') => ({ 'x-wm-attempt': attempt, 'x-wm-op': op });

async function closeAndRecord(lease: Awaited<ReturnType<typeof opened>>['lease'], adapter: FixtureAdapter) {
  lease.stopNewActions('test'); await lease.settle();
  const { record } = await lease.seal();
  await lease.release(); await adapter.stop();
  return record;
}

test('review r7 §2.1 revived-before-send: a session that loses its shard after pre-registering a request never transmits it', async () => {
  const { runDir, config } = simRun('before-send');
  let transmitted = 0, takenOver = false;
  const proto = ScriptedProvider.prototype as unknown as { reply: (wire: unknown) => unknown };
  const reply = proto.reply, write = ShardLedger.prototype.write;
  proto.reply = function (this: unknown, wire: unknown) { transmitted++; return reply.call(this, wire); };
  ShardLedger.prototype.write = function (this: ShardLedger, file, row, durable) {
    write.call(this, file, row, durable);
    // B takes the shard (the old holder looks dead to it) right after A's pre-registration is durable.
    if (!takenOver && file === 'requests' && (row as { phase?: string }).phase === 'sent') { takenOver = true; acquireShard(runDir, 0, 'B', { alive: () => false }); }
  };
  try { await assert.rejects(runWorker(runDir, config, { worker: 0, workers: 1 }), /no longer current/); } finally { proto.reply = reply; ShardLedger.prototype.write = write; }
  assert.equal(transmitted, 0, 'the transport was called after the shard was lost (d437292: 1)');
  assert.deepEqual(rowsOf<{ phase: string }>(runDir, 'requests').map(r => r.phase), ['sent'], 'the pre-registration stays, nothing completed');
  const fates = readdirSync(join(shardDir(runDir, 0), 'authority')).filter(n => n.endsWith('.fate.json')).map(n => JSON.parse(readFileSync(join(shardDir(runDir, 0), 'authority', n), 'utf8')) as { fate: string; kind: string });
  assert.deepEqual(fates.map(f => [f.kind, f.fate]), [['send', 'not_sent']], 'the transport side recorded that nothing left');
});

test('review r7 §2.1 commit-after-handover: a write accepted before the epoch changed does not commit after it', async () => {
  let stale = false;
  const adapter = new FixtureAdapter({ hooks: { beforeCommit: async () => { stale = true; } } });
  const a = await opened(adapter, 'A', { fence: () => { if (stale) throw new StaleEpochError('epoch 1 is no longer current'); } });
  const res = await post(`${a.entry}/api/contacts/c-104`, { ...PORTO, form_token: await tokenOf(a.entry, 'c-104') }, tags('A:1'));
  const record = await closeAndRecord(a.lease, adapter);
  assert.notEqual(res.status, 200, 'd437292: 200, committed after the epoch was lost');
  assert.deepEqual(record.receipts.map(r => r.status), ['rejected_stale_epoch']);
  assert.equal(record.final_sha256, record.witness.initial_sha256, 'nothing was written');
});

test('review r7 §2.1 missing labels: a business write without its attempt or operation label writes nothing', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'A');
  const token = await tokenOf(a.entry, 'c-104');
  const statuses: number[] = [];
  for (const headers of [{}, { 'x-wm-attempt': 'A' }, { 'x-wm-attempt': 'A', 'x-wm-op': '' }, { 'x-wm-op': 'A:1' }] as Array<Record<string, string>>) statuses.push((await post(`${a.entry}/api/contacts/c-104`, { ...PORTO, form_token: token }, headers)).status);
  const record = await closeAndRecord(a.lease, adapter);
  assert.deepEqual(statuses, [428, 428, 428, 428], `d437292: ${statuses.join(', ')} (no label and no op were committed)`);
  assert.equal(record.receipts.filter(r => r.status === 'committed').length, 0);
  assert.equal(record.final_sha256, record.witness.initial_sha256);
});

test('review r7 §2.1 same operation twice: one write; the same payload gets the first receipt again, another payload is refused', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'A');
  const token = await tokenOf(a.entry, 'c-104');
  const first = await post(`${a.entry}/api/contacts/c-104`, { ...PORTO, form_token: token }, tags('A:1'));
  const again = await post(`${a.entry}/api/contacts/c-104`, { ...PORTO, form_token: token }, tags('A:1'));
  const other = await post(`${a.entry}/api/contacts/c-104`, { ...PORTO, phone: '+351 900 000 000', form_token: token }, tags('A:1'));
  const bodies = [await first.json(), await again.json()] as Array<{ version?: number; seq?: number }>;
  const record = await closeAndRecord(a.lease, adapter);
  assert.deepEqual([first.status, again.status, other.status], [200, 200, 409]);
  assert.deepEqual(bodies.map(b => [b.seq, b.version]), [[1, 2], [1, 2]], 'd437292: versions 2 then 3 (two writes for one operation)');
  assert.equal(record.receipts.filter(r => r.status === 'committed').length, 1);
  assert.equal((record.final_state as { contact_writes: unknown[] }).contact_writes.length, 1);
});

test('review r7 §2.4 wrong object: a write is bound to the object its form was rendered for', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'A');
  const porto = await tokenOf(a.entry, 'c-104');
  const statuses = [
    (await post(`${a.entry}/api/contacts/c-102`, { ...PORTO, form_token: porto }, tags('A:1'))).status, // Berlin with Porto's form
    (await post(`${a.entry}/api/contacts/c-104`, { ...PORTO }, tags('A:2'))).status, // no form at all
    (await post(`${a.entry}/api/contacts/c-104`, { ...PORTO, form_token: 'f'.repeat(18) }, tags('A:3'))).status // a token never issued
  ];
  const record = await closeAndRecord(a.lease, adapter);
  assert.deepEqual(statuses, [409, 409, 409], `d437292: ${statuses.join(', ')}`);
  assert.equal(record.final_sha256, record.witness.initial_sha256, 'no record was written');
});

test('review r7 §2.1 claim epoch: a claim whose epoch is not the epoch of the session that holds it is not formal', async () => {
  const { runDir, config } = simRun('claim-epoch');
  await runWorker(runDir, config, { worker: 0, workers: 1 });
  assert.equal(summarizeRun(runDir).gate.formal, true);
  const dir = join(runDir, 'claims'), [name] = readdirSync(dir);
  const claim = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  writeFileSync(join(dir, name), JSON.stringify({ ...claim, epoch: 880 }) + '\n');
  const summary = summarizeRun(runDir);
  assert.equal(summary.gate.formal, false, 'd437292: formal with a claim of epoch 880');
  assert.match(summary.ledger_problems.join('\n'), /claim/);
});

test('review r7 §2.1 handover: a write accepted before the shard changed hands gets a fate, never commits, and the takeover records it', async () => {
  const { runDir, config } = simRun('handover');
  const at = Faults.prototype.at;
  let handed: { epoch: number } | undefined;
  // Between acceptance and commit of A's write, B starts the way a session starts: newer epoch, then the handover.
  Faults.prototype.at = function (this: Faults, point) {
    if (point === 'env.accepted' && !handed) {
      const b = acquireShard(runDir, 0, 'B', { alive: () => false });
      recordHandover(runDir, b, parkOpenEffects(authorityDir(shardDir(runDir, 0)), b));
      handed = b;
    }
    return at.call(this, point);
  };
  try { await assert.rejects(runWorker(runDir, config, { worker: 0, workers: 1 }), /no longer current/); } finally { Faults.prototype.at = at; }
  const handover = JSON.parse(readFileSync(join(runDir, 'locks', 'w0', 'epoch-000002.handover.json'), 'utf8')) as { parked: Array<{ kind: string; went: boolean }> };
  assert.deepEqual(handover.parked.map(p => [p.kind, p.went]), [['write', false]], 'the accepted write was in flight at the handover, before its go');
  const journal = () => readRows<{ type: string; status?: string }>(join(shardDir(runDir, 0), 'env', 'journal.jsonl')).rows.filter(r => r.type === 'receipt');
  assert.deepEqual(journal().map(r => r.status), ['rejected_stale_epoch'], 'the old generation committed nothing after it lost the shard');
  // A later session takes over again, quarantines A's attempt and runs the cell on a fresh copy: one commit in all.
  await runWorker(runDir, config, { worker: 0, workers: 1, registry: { alive: () => false } });
  assert.deepEqual(journal().map(r => r.status), ['rejected_stale_epoch', 'committed']);
  const summary = summarizeRun(runDir);
  assert.deepEqual([summary.gate.formal, summary.groups[0].strict_success], [true, 1], JSON.stringify(summary.gate));
});

/** A backend that turns "Save changes" into the fixture's HTTP write, tagged with the operation of the step. */
function httpSaveBackend(entry: string, token: string, attempt: string, op: () => string | null): { backend: ToolBackend; writes: number[] } {
  const writes: number[] = [];
  const base = recordingBackend(recorder());
  let phone = '';
  return {
    writes, backend: {
      ...base,
      act: async input => {
        const fields = input.fields as Array<{ value: string }> | undefined;
        if (input.kind === 'fill' && input.name === 'Phone') phone = String(input.value ?? fields?.[0]?.value ?? '');
        if (input.kind === 'click' && input.name === 'Save changes') writes.push((await post(`${entry}/api/contacts/c-104`, { phone, email: PORTO.email, form_token: token }, tags(op() ?? '', attempt))).status);
        return base.act(input);
      }
    }
  };
}

test('review r7 §2.5 cross-tool redo: steps a replay script dispatched, sent again in a batch, write nothing more', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'att');
  const script: ScriptStep[] = [{ kind: 'fill', role: 'textbox', name: 'Phone', value: PORTO.phone }, { kind: 'click', role: 'button', name: 'Save changes' }];
  const library = new LibraryView({ path: 'x', sha256: 'y', file: { schema: 'wm-ablation-library/1', frozen_at: 'now', entries: [{ name: 'task-a', task_id: 'a', description: 'Do it', steps: script, captured_from: { run: 'r', cell: 'c', attempt_id: 'a1', verdict_id: 'v1' } }] } });
  let op: string | null = null, turn = 0;
  const { backend, writes } = httpSaveBackend(a.entry, await tokenOf(a.entry, 'c-104', 'att'), 'att', () => op);
  const decide = (): ScriptedDecision => (++turn === 1 ? { calls: [{ name: 'replay', args: { action: 'run', name: 'task-a' } }] } : turn === 2 ? { calls: [{ name: 'batch', args: { steps: script } }] } : { calls: [{ name: 'done', args: { status: 'completed' } }] });
  const ledger = new ShardLedger(tmp('redo'));
  const deps: AgentDeps = {
    arm: armById('L3'), issue: a.issue, provider: new ScriptedProvider({ decide }), meter: new ProviderMeter(ledger, loadPriceTable(prices)), ledger, backend, library,
    limits: { maxTurns: 10, maxToolCalls: 10, maxMicroActions: 20, timeBudgetMs: 30_000 }, retry: { maxRetries: 0, backoffMs: [0] }, sampling: {},
    attempt: { attempt_id: 'att', cell: 'cell-att' }, deadline: new Deadline(30_000), onDispatch: id => { op = id; }
  };
  const result = await runAgent(deps);
  ledger.close();
  const record = await closeAndRecord(a.lease, adapter);
  assert.equal(result.outcome, 'done');
  assert.deepEqual(writes, [200, 200], 'both Save clicks reached the site');
  assert.equal(record.receipts.filter(r => r.status === 'committed').length, 1, 'd437292: two committed writes (seq 2 and 4)');
  assert.equal((record.final_state as { contact_writes: unknown[] }).contact_writes.length, 1);
  assert.ok(existsSync(ledgerPath(ledger.dir, 'actions')));
});
