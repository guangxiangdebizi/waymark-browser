import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog, sessionKey } from '../src/audit/AuditLog.js';
import { DeclarativeScriptStore, executeScriptCommand, type ManageScriptsInput } from '../src/browser/DeclarativeScripts.js';
import type { WaymarkError } from '../src/errors.js';

// #290: a script is made of the caller's own work, whoever else works in the same Waymark. No browser: the ledger is written here.

const who = (session: string, agent = 'desk', more: Partial<Actor> = {}): Actor => ({ agent, session, source: 'declared', transport: 'mcp-http', ...more });

function desk(t: TestContext, { apart = false } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'wm-sources-')), audit = new AuditLog(folder), store = new DeclarativeScriptStore(folder);
  t.after(async () => { await audit.flush(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const runtime = { taskSettings: { forbidCrossTask: apart }, batch: async () => { throw new Error('nothing is run here'); }, tabs: async () => ({ id: 1 }), profileOf: async () => 'default' };
  /** One order dealt with, as an act on a page writes it down. */
  const refund = (actor: Actor | undefined, order: string, { site = 'http://shop.test', profile = undefined as string | undefined, button = '#send' } = {}) => {
    const url = `${site}/orders/${order}`, at = { url, title: 'Order' }, step = (action: string, target: object, before = at) => audit.record({ action, target, before, after: at, status: 'success', pageId: 1, ...(profile ? { profile } : {}) });
    const work = () => { step('navigate', { action: 'url', url }, { url: 'about:blank', title: '' }); step('fill', { selector: '#amount' }); step('click', { selector: button }); };
    if (actor) runAs(actor, work); else work();
  };
  const synthesize = (actor: Actor | undefined, input: Partial<ManageScriptsInput> = {}) => {
    const call = () => executeScriptCommand(store, audit, runtime as never, { action: 'synthesize', ...input }) as Promise<any>;
    return actor ? runAs(actor, call) : call();
  };
  return { audit, store, refund, synthesize };
}
const address = (made: any) => made.steps[0].url;

test('without a session, the script is made of the caller\'s work and not of the last work of anybody', async t => {
  const { refund, synthesize, store } = desk(t);
  for (const order of ['1', '2', '3']) refund(who('mine'), order);
  for (const order of ['7', '8', '9']) refund(who('theirs', 'codex'), order, { site: 'http://other.test', profile: 'their-account' });
  const made = await synthesize(who('mine'), { name: 'refund' });
  assert.equal(address(made), 'http://shop.test/orders/{{orders}}');
  assert.deepEqual([made.sessions, made.runs, made.others], [['mine'], 3, undefined]);
  assert.deepEqual([store.require('refund').history?.sources, store.require('refund').history?.profile], [['mine'], undefined]);
  assert.doesNotMatch(made.next, /own work/);
});

test('a caller without any work of its own is told so and shown whose work there is, and nothing is saved', async t => {
  const { refund, synthesize, store } = desk(t);
  refund(who('theirs', 'codex'), '7', { site: 'http://other.test' });
  await assert.rejects(synthesize(who('new'), { name: 'refund' }), (error: WaymarkError) => {
    assert.equal(error.code, 'USAGE');
    assert.match(error.message, /This session has no work in the ledger.*Name the session that did it: theirs \(codex, 3 steps, last 20/s);
    assert.deepEqual((error.data.sessions as Array<{ session: string }>).map(item => item.session), ['theirs']);
    return error.data.reason === 'NO_OWN_WORK';
  });
  assert.deepEqual(store.list(), []);
  const made = await synthesize(who('new'), { session: 'theirs' });
  assert.equal(address(made), 'http://other.test/orders/7');
  assert.deepEqual(made.others, [{ session: 'theirs', agent: 'codex', runs: 1 }]);
  assert.match(made.next, /Not only your own work is in it: codex \(session theirs, 1 run\)/);
});

test('what Waymark did by itself is not offered as somebody\'s work', async t => {
  const { audit, synthesize } = desk(t);
  audit.record({ action: 'tabs.new', status: 'success', pageId: 1, after: { url: 'about:blank', title: '' } });
  await assert.rejects(synthesize(who('new')), (error: WaymarkError) => /Do the task first/.test(error.message) && (error.data.sessions as unknown[]).length === 0);
});

test('looking at a page is no work of one\'s own', async t => {
  const { audit, refund, synthesize } = desk(t);
  refund(who('theirs'), '7');
  runAs(who('mine'), () => audit.record({ action: 'read', status: 'success', pageId: 1, after: { url: 'http://shop.test/', title: '' } }));
  await assert.rejects(synthesize(who('mine')), /has no work in the ledger/);
});

test('sessions that ended the same way are taken along from the same profile only, and the reply says whose they are', async t => {
  const { refund, synthesize } = desk(t);
  refund(who('yesterday', 'codex'), '1', { profile: 'shop-a' });
  refund(who('another account', 'codex'), '2', { profile: 'shop-b' });
  refund(who('no account'), '3');
  refund(who('another button'), '4', { profile: 'shop-a', button: '#delete' });
  refund(who('mine'), '5', { profile: 'shop-a' });
  const made = await synthesize(who('mine'));
  assert.deepEqual(made.sessions, ['yesterday', 'mine']);
  assert.deepEqual(made.others, [{ session: 'yesterday', agent: 'codex', runs: 1 }]);
  assert.match(made.next, /codex \(session yesterday, 1 run\)/);
});

test('a run belongs to the profile its work was done in, also when it looked elsewhere first', async t => {
  const { audit, refund, synthesize, store } = desk(t);
  runAs(who('mine'), () => audit.record({ action: 'navigate', target: { action: 'url', url: 'http://news.test/' }, after: { url: 'http://news.test/', title: '' }, status: 'success', pageId: 2, profile: 'news' }));
  refund(who('mine'), '1');
  await synthesize(who('mine'), { name: 'refund' });
  assert.equal(store.require('refund').history?.profile, undefined, 'the default profile, where the refund was entered');
});

test('several connections with one job, or with one name on the command line, are one session', async t => {
  const { refund, synthesize } = desk(t);
  const job = () => who('job::refunds', 'waymark-cli', { transport: 'cli' });
  refund(job(), '1'); refund(who('terminal-2'), '8', { site: 'http://other.test' }); refund(job(), '2');
  const made = await synthesize(job());
  assert.deepEqual([made.runs, made.sessions, address(made)], [2, ['job::refunds'], 'http://shop.test/orders/{{orders}}']);
});

test('two agents that gave their sessions one name are still two', async t => {
  const { audit, refund, synthesize } = desk(t);
  for (const session of ['a', 'b']) audit.labelSession(sessionKey(who(session)), 'refunds');
  refund(who('a'), '1'); refund(who('b'), '2', { site: 'http://other.test' }); refund(who('a'), '3');
  const mine = await synthesize(who('a'));
  assert.deepEqual([mine.sessions, address(mine)], [['a'], 'http://shop.test/orders/{{orders}}']);
  // whoami shows `a`, name_session gave `refunds`: both find it, and the second finds the two.
  assert.deepEqual((await synthesize(who('a'), { session: 'a' })).sessions, ['a']);
  const both = await synthesize(who('a'), { session: 'refunds' });
  assert.deepEqual([both.sessions, both.others], [['a', 'b'], [{ session: 'b', agent: 'desk', runs: 1 }]]);
});

test('where tasks are kept apart, the work of another task is neither taken nor named', async t => {
  const { refund, synthesize } = desk(t, { apart: true });
  refund(who('theirs', 'codex', { taskId: 't1' }), '1');
  const denied = (error: WaymarkError) => error.data.reason === 'NO_OWN_WORK' && !/theirs|codex/.test(error.message + JSON.stringify(error.data));
  await assert.rejects(synthesize(who('mine', 'desk', { taskId: 't2' })), denied);
  await assert.rejects(synthesize(who('mine', 'desk', { taskId: 't2' }), { session: 'theirs' }), { code: 'TAB_OWNED_BY_OTHER_TASK' });
  refund(who('mine', 'desk', { taskId: 't2' }), '2');
  const made = await synthesize(who('mine', 'desk', { taskId: 't2' }));
  assert.deepEqual([made.sessions, made.others], [['mine'], undefined]);
});

test('work that Waymark\'s own process did without a caller is found by itself', async t => {
  const { refund, synthesize } = desk(t);
  refund(who('theirs'), '1', { site: 'http://other.test' }); refund(undefined, '2'); refund(who('theirs'), '3', { site: 'http://other.test' });
  assert.equal(address(await synthesize(undefined)), 'http://shop.test/orders/2');
});
