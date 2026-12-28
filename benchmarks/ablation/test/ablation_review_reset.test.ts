import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FixtureAdapter } from '../adapters/fixtureForm.js';
import type { EnvironmentLease, LeaseRequest } from '../adapters/types.js';
import { StaleEpochError } from '../claims.js';
import { createRuntime, DEFAULT_RUN_CONFIG } from '../config.js';
import { ShardLedger } from '../ledger.js';
import { LibraryView } from '../library.js';
import { ProviderMeter } from '../meter.js';
import { loadPriceTable } from '../prices.js';
import { ScriptedProvider } from '../providers/scripted.js';
import { BrowserAttemptRunner } from '../runners.js';
import { Deadline } from '../stepRunner.js';
import type { PlanCell } from '../types.js';

/**
 * Review r5 §3 and r6 §2.3: one initial state per attempt, and a business write belongs to the lease it was issued
 * under. r6 实测 on f023311: A's contact address used after A was released and B restored returned 200 and wrote into
 * B (generation 2), and A's old seal() read B's end state. Here every lease has its own entry, the environment keeps
 * its own deadline, old handles do nothing, and a failed cleanup quarantines the environment. Six cases: late request
 * headers, late body, late accepted receipt, same path after the switch, old handle, failed cleanup.
 */

const prices = loadPriceTable(join(import.meta.dirname, '..', 'prices', 'scripted-test.json'));
const owner = (attempt_id: string, epoch = 1) => ({ run_id: 'r', cell: `cell-${attempt_id}`, attempt_id, worker: 0, session_id: 's', epoch });
const leaseOf = (adapter: FixtureAdapter, attempt_id: string, extra: Partial<LeaseRequest> = {}) => adapter.lease({ owner: owner(attempt_id), task_id: 'contact-edit', seed_position: 0, fence: () => undefined, ...extra });
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `wm-abl-r6-lease-${name}-`));

async function opened(adapter: FixtureAdapter, attempt_id: string, extra: Partial<LeaseRequest> = {}) {
  const lease = await leaseOf(adapter, attempt_id, extra);
  await lease.restore();
  const { issue } = await lease.prepare();
  const start = new URL(issue.startUrl), entry = `${start.origin}${start.pathname.split('/').slice(0, 3).join('/')}`;
  return { lease, issue, entry };
}

const post = (url: string, body: object, headers: Record<string, string> = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
/** Review r7 §2.1/§2.4: a business write carries its labels and the form token of its object, or it is refused at once. */
const labelled = (attempt: string, op: string) => ({ 'x-wm-attempt': attempt, 'x-wm-op': op });
const tokenOf = async (entry: string, id: string) => /name="form_token" value="([^"]+)"/.exec(await (await fetch(`${entry}/contacts/${id}/edit`)).text())![1];
const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10)); };

/** Starts a business write whose body is sent later (a request still in transit). */
function slowWrite(url: string, body: object, headers: Record<string, string> = {}): { finish: () => Promise<number | string> } {
  const target = new URL(url);
  let resolveStatus: (code: number | string) => void;
  const status = new Promise<number | string>(resolve => { resolveStatus = resolve; });
  const req = request({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked', ...headers } }, res => { res.resume(); resolveStatus(res.statusCode ?? 0); });
  req.on('error', err => resolveStatus(`error ${(err as NodeJS.ErrnoException).code ?? err.message}`));
  const text = JSON.stringify(body);
  req.write(text.slice(0, 5));
  req.flushHeaders();
  return { finish: async () => { req.end(text.slice(5)); return await status; } };
}

const inflight = (lease: EnvironmentLease) => (lease as unknown as { inflight: Set<unknown> }).inflight.size;

test('review r5 §3: site storage written in one attempt is not visible to the next attempt after reset', async () => {
  const adapter = new FixtureAdapter();
  const { runtime, dir } = await createRuntime(DEFAULT_RUN_CONFIG.wait_policy);
  const seen: Array<Record<string, unknown>> = [], witnesses: Array<Record<string, unknown> | undefined> = [];
  const helper = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
  const helperPage = await runtime.getPage(helper.id);
  let origin = '';
  const attemptPage = () => helperPage.context().pages().find(p => p.url().startsWith(origin))!;
  const effects = [
    async () => { await attemptPage().evaluate(async () => { localStorage.setItem('wm-marker', 'A'); sessionStorage.setItem('wm-marker', 'A'); document.cookie = 'wm-marker=A; path=/; max-age=3600'; indexedDB.open('wm-marker-db', 1); await caches.open('wm-marker-cache'); }); },
    async () => { seen.push(await attemptPage().evaluate(async () => ({ local: localStorage.getItem('wm-marker'), cookie: document.cookie, idb: (await indexedDB.databases()).map(d => d.name), caches: await caches.keys() }))); }
  ];
  const ledger = new ShardLedger(tmp('storage'));
  try {
    for (const [i, effect] of effects.entries()) {
      const provider = new ScriptedProvider({ decide: () => ({ calls: [{ name: 'done', args: { status: 'completed' } }] }) });
      const send = provider.send;
      Object.defineProperty(provider, 'send', { value: async (wire: never, signal: never) => { await effect(); return send(wire, signal); } });
      const runner = new BrowserAttemptRunner(runtime, { ledger, meter: new ProviderMeter(ledger, prices), library: new LibraryView(undefined), providerFor: () => provider, agent: { limits: { maxTurns: 3, maxToolCalls: 3, maxMicroActions: 3, timeBudgetMs: 30_000 }, retry: { maxRetries: 0, backoffMs: [0] }, sampling: {} } });
      const cell: PlanCell = { key: `c${i}`, order: i, block: 'b', coords: { study: 's', release: 'fixture-1', benchmark: 'fixture', task_id: 'order-lookup', seed_position: 0, rep: 0, model: 'scripted', arm: 'L0' } };
      const lease = await adapter.lease({ owner: owner(`storage-${i}`), task_id: 'order-lookup', seed_position: 0, fence: () => undefined });
      await lease.restore();
      const { issue } = await lease.prepare();
      origin = issue.allowedOrigins[0];
      const result = await runner.run(cell, { attempt_id: `storage-${i}`, n: 1 }, issue, { startClock: ms => new Deadline(ms), cutoff: reason => lease.stopNewActions(reason) });
      witnesses.push(result.browser_witness);
      await lease.settle(); await lease.seal(); await lease.release();
    }
  } finally {
    ledger.close();
    await runtime.close().catch(() => undefined);
    await adapter.stop();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* browser may hold a file */ }
  }
  assert.deepEqual(seen, [{ local: null, cookie: '', idb: [], caches: [] }], 'attempt B sees nothing attempt A stored');
  assert.deepEqual(witnesses.map(w => w && [w.cookies, w.local_storage, w.session_storage, w.indexed_db, w.cache_storage]), [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]], 'each attempt witnesses an empty browser state');
});

test('review r6 §2.3 (1, late request headers): A\'s address used after B was restored never reaches B', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'A');
  a.lease.stopNewActions('test'); await a.lease.settle(); await a.lease.seal(); await a.lease.release();
  const b = await opened(adapter, 'B');
  const late = await post(`${a.entry}/api/contacts/c-104`, { phone: '+351 912 000 431', email: 'l.ortiz@example.test' }).then(res => res.status, err => `refused ${(err as Error).name}`);
  assert.notEqual(late, 200, 'the old address answered 200');
  b.lease.stopNewActions('test'); await b.lease.settle();
  const { record } = await b.lease.seal();
  await b.lease.release(); await adapter.stop();
  assert.deepEqual([record.receipts.length, record.final_sha256], [0, record.witness.initial_sha256], 'B holds nothing of A');
});

test('review r6 §2.3 (2, late body): a write whose body is still in transit when A seals is abandoned, never applied anywhere', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'A');
  const inTransit = slowWrite(`${a.entry}/api/contacts/c-104`, { phone: '+351 912 000 431', email: 'l.ortiz@example.test', form_token: await tokenOf(a.entry, 'c-104') }, labelled('A', 'A:1'));
  await until(() => inflight(a.lease) === 1);
  a.lease.stopNewActions('test');
  assert.equal((await a.lease.settle(100)).pending, 1);
  const { record: recordA } = await a.lease.seal();
  await a.lease.release();
  const b = await opened(adapter, 'B');
  assert.notEqual(await inTransit.finish(), 200, 'the late body was answered as committed');
  b.lease.stopNewActions('test'); await b.lease.settle();
  const { record: recordB } = await b.lease.seal();
  await b.lease.release(); await adapter.stop();
  assert.deepEqual([recordA.pending, recordA.receipts.map(r => r.status), recordA.final_sha256 === recordA.witness.initial_sha256], [1, ['abandoned'], true], 'A: accepted, then abandoned at seal');
  assert.deepEqual([recordB.receipts.length, recordB.final_sha256 === recordB.witness.initial_sha256], [0, true], 'B holds nothing of A');
});

test('review r6 §2.3 (3, late accepted receipt): a write accepted before the cutoff and committed after it is converged and keeps all three times', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const adapter = new FixtureAdapter({ hooks: { beforeCommit: () => gate } });
  const a = await opened(adapter, 'A');
  const write = post(`${a.entry}/api/contacts/c-104`, { phone: '+351 912 000 431', email: 'l.ortiz@example.test', form_token: await tokenOf(a.entry, 'c-104') }, labelled('A', 'A:1'));
  await until(() => inflight(a.lease) === 1);
  a.lease.stopNewActions('test');
  const late = await post(`${a.entry}/api/onboarding`, { full_name: 'after cutoff' });
  assert.equal(late.status, 409, 'a write arriving after the cutoff is refused');
  setTimeout(release, 30);
  const settled = await a.lease.settle(2000);
  assert.equal((await write).status, 200);
  const { record } = await a.lease.seal();
  await a.lease.release(); await adapter.stop();
  assert.equal(settled.pending, 0);
  const committed = record.receipts.find(r => r.status === 'committed')!;
  assert.ok(committed.accepted_at <= record.timeline.cutoff_at && record.timeline.cutoff_at <= committed.committed_at! && committed.committed_at! <= committed.booked_at, JSON.stringify([committed, record.timeline.cutoff_at]));
  assert.deepEqual([committed.op_id, committed.attempt_id, committed.effect], ['A:1', 'A', { kind: 'contact_write', contact_id: 'c-104', seq: 1, version_before: 1, version: 2 }]);
  assert.deepEqual(record.receipts.map(r => r.status), ['rejected_after_cutoff', 'committed']);
});

test('review r6 §2.3 (4, same path after the switch): another lease\'s path or another attempt\'s tag is quarantined, not served', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'A');
  const tokenPath = new URL(a.entry).pathname;
  a.lease.stopNewActions('test'); await a.lease.settle(); await a.lease.seal(); await a.lease.release();
  const b = await opened(adapter, 'B');
  const origin = new URL(b.entry).origin;
  assert.equal((await post(`${origin}${tokenPath}/api/contacts/c-104`, { phone: 'x' })).status, 410, 'A\'s path on B\'s entry');
  assert.equal((await post(`${b.entry}/api/contacts/c-104`, { phone: 'x' }, { 'x-wm-attempt': 'A' })).status, 409, 'B\'s path tagged with attempt A');
  b.lease.stopNewActions('test'); await b.lease.settle();
  const { record } = await b.lease.seal();
  await b.lease.release(); await adapter.stop();
  assert.deepEqual([record.receipts.length, record.quarantined.length, record.final_sha256 === record.witness.initial_sha256], [0, 2, true]);
});

test('review r6 §2.3 (5, old handle): a sealed or released lease issues, witnesses, settles and seals nothing', async () => {
  const adapter = new FixtureAdapter();
  const a = await opened(adapter, 'A');
  a.lease.stopNewActions('test'); await a.lease.settle(); await a.lease.seal(); await a.lease.release();
  const b = await opened(adapter, 'B');
  await assert.rejects(a.lease.prepare(), /old handle/);
  await assert.rejects(a.lease.restore(), /old handle/);
  await assert.rejects(a.lease.settle(), /old handle/);
  await assert.rejects(a.lease.seal(), /old handle/);
  assert.throws(() => a.lease.enforceDeadline(performance.now() + 1000), /old handle/);
  a.lease.stopNewActions('old handle');
  b.lease.stopNewActions('test'); await b.lease.settle();
  const { record } = await b.lease.seal();
  await b.lease.release(); await adapter.stop();
  assert.equal(record.timeline.cutoff_reason, 'test', 'the old handle did not cut B off');
});

test('review r6 §2.3 (6, failed cleanup): an entry that cannot be retired quarantines the environment; no further lease', async () => {
  const adapter = new FixtureAdapter({ hooks: { confirmRetired: async () => { throw new Error('port still bound'); } } });
  const a = await opened(adapter, 'A');
  a.lease.stopNewActions('test'); await a.lease.settle();
  await assert.rejects(a.lease.seal(), /port still bound/);
  const released = await a.lease.release();
  assert.equal(released.clean, false);
  assert.match(adapter.quarantined ?? '', /could not be retired/);
  await assert.rejects(leaseOf(adapter, 'B'), /quarantined/);
});

test('review r6 §2.3: the environment enforces the deadline itself, and refuses writes of a session that lost its epoch', async () => {
  const dir = tmp('deadline');
  const adapter = new FixtureAdapter({ journalPath: join(dir, 'env', 'journal.jsonl'), recordDir: join(dir, 'env') });
  const a = await opened(adapter, 'A');
  a.lease.enforceDeadline(performance.now() + 40);
  await new Promise(r => setTimeout(r, 80));
  assert.equal((await post(`${a.entry}/api/onboarding`, { full_name: 'after the deadline' })).status, 409);
  await a.lease.settle();
  const { record: recordA, ref } = await a.lease.seal();
  await a.lease.release();
  assert.deepEqual([recordA.timeline.cutoff_reason, recordA.receipts.map(r => r.status)], ['environment deadline', ['rejected_after_cutoff']], 'no one called stopNewActions');
  assert.equal(ref.path, 'env/A.json');
  const journal = readFileSync(join(dir, recordA.journal.path)).subarray(recordA.journal.from, recordA.journal.to).toString('utf8');
  assert.match(journal, /"type":"receipt".*rejected_after_cutoff/);
  let stale = false;
  const b = await opened(adapter, 'B', { fence: () => { if (stale) throw new StaleEpochError('epoch 1 is no longer current'); } });
  stale = true;
  assert.equal((await post(`${b.entry}/api/onboarding`, { full_name: 'stale session' })).status, 409);
  b.lease.stopNewActions('test'); await b.lease.settle();
  const { record: recordB } = await b.lease.seal();
  await b.lease.release(); await adapter.stop();
  assert.deepEqual(recordB.receipts.map(r => r.status), ['rejected_stale_epoch']);
});
