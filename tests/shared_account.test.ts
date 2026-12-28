import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { withCallSignal } from '../src/core/callSignal.js';
import { bearsOn, HOLD_MS, SharedWork, type Change, type Work } from '../src/core/sharedWork.js';
import type { TaskStore } from '../src/tasks/TaskStore.js';
import { sharedSite } from './fixtures/sharedSite.js';
import { waymarkHarness, type Agent, type WaymarkHarness } from './fixtures/waymarkServer.js';

// #187: two tasks, two tabs, one account. Each AI does what is right for what it saw, and looks again when it is told to.
const { state, site } = sharedSite();
let h: WaymarkHarness, a: Agent, b: Agent;
before(async () => { h = await waymarkHarness(site); });
after(() => h.close());
beforeEach(async () => {
  Object.assign(state, { signedIn: true, drafts: { 1: 'First line', 2: 'Other draft' }, posts: [], basket: ['Paper', 'Pens'], orders: [] });
  await a?.close(); await b?.close();
  for (const task of (h.runtime.tasks as TaskStore).active()) h.runtime.tasks!.finish(task.id, 'done', false);
  [a, b] = [await h.agent('claude-code'), await h.agent('codex')];
  await a.call('name_session', { name: 'Weekly update' });
  await b.call('name_session', { name: 'Shop order' });
  const { data } = await a.call('tabs', { action: 'new', url: h.base + '/enter' });
  await a.call('tabs', { action: 'close', page: data.id });
});

const TOLD = ['CLAIMED_BY_OTHER_TASK', 'CHANGED_BY_OTHER_TASK'];
const open = async (agent: Agent, path: string) => (await agent.call('tabs', { action: 'new', url: h.base + path })).data.id as number;
const fill = (agent: Agent, page: number, value: string) => agent.call('act', { page, kind: 'fill', name: 'Text', value });
const click = (agent: Agent, page: number, name: string) => agent.call('act', { page, kind: 'click', name });
const told = (reply: { ok: boolean; data: Record<string, any> }) => !reply.ok && TOLD.includes(reply.data.code);

test('lost edit: two tasks add to one draft, one after the other', async () => {
  const [mine, theirs] = [await open(a, '/draft/1'), await open(b, '/draft/1')];
  assert.ok((await fill(a, mine, 'First line\nfrom A')).ok);
  assert.ok((await click(a, mine, 'Save')).ok);
  await fill(b, theirs, 'First line\nfrom B');
  if (told(await click(b, theirs, 'Save'))) {
    await b.call('navigate', { page: theirs, action: 'reload' });
    await fill(b, theirs, `${state.drafts[1]}\nfrom B`);
    assert.ok((await click(b, theirs, 'Save')).ok);
  }
  assert.match(state.drafts[1], /from A/);
  assert.match(state.drafts[1], /from B/);
});

test('lost edit: one saves while the other still has unsaved text in the same draft', async () => {
  const [mine, theirs] = [await open(a, '/draft/1'), await open(b, '/draft/1')];
  assert.ok((await fill(a, mine, 'First line\nfrom A')).ok);
  const typed = await fill(b, theirs, 'First line\nfrom B');
  if (typed.ok) await click(b, theirs, 'Save');
  assert.ok((await click(a, mine, 'Save')).ok, 'whoever was there first goes on');
  if (!typed.ok) {
    assert.equal(typed.data.code, 'CLAIMED_BY_OTHER_TASK');
    assert.match(typed.text, /Weekly update/);
    await b.call('navigate', { page: theirs, action: 'reload' });
    assert.ok((await fill(b, theirs, `${state.drafts[1]}\nfrom B`)).ok);
    assert.ok((await click(b, theirs, 'Save')).ok);
  }
  assert.match(state.drafts[1], /from A/);
  assert.match(state.drafts[1], /from B/);
});

test('one slow draft check does not block the checks in other tabs of that account', async () => {
  const c = await h.agent('editor');
  const slow = await open(a, '/draft/1'), quick = await open(b, '/draft/1'), mine = await open(c, '/draft/1');
  await Promise.all([a.call('snapshot', { page: slow }), b.call('snapshot', { page: quick })]);
  const blocked = (await h.runtime.getPage(slow)).mainFrame();
  const ready = (await h.runtime.getPage(quick)).mainFrame();
  const first = blocked.locator, second = ready.locator;
  let waiting = false, concurrent = false;
  const release = Promise.withResolvers<void>();
  blocked.locator = (...args) => {
    const result = first.apply(blocked, args);
    result.textContent = async () => {
      waiting = true;
      await Promise.race([release.promise, new Promise(done => setTimeout(done, 120))]);
      waiting = false;
      return '{"value":[]}';
    };
    return result;
  };
  ready.locator = (...args) => {
    concurrent ||= waiting;
    release.resolve();
    return second.apply(ready, args);
  };
  try {
    const answer = await fill(c, mine, 'Edited');
    assert.ok(answer.ok, answer.text);
    assert.equal(concurrent, true);
  } finally {
    release.resolve();
    blocked.locator = first;
    ready.locator = second;
    await c.close();
  }
});

test('double submit: two tasks publish the same post', async () => {
  const [mine, theirs] = [await open(a, '/new'), await open(b, '/new')];
  await fill(a, mine, 'Big news'); await fill(b, theirs, 'Big news');
  const [first, second] = await Promise.all([click(a, mine, 'Publish'), click(b, theirs, 'Publish')]);
  assert.deepEqual(state.posts, ['Big news']);
  assert.equal([first, second].filter(reply => reply.ok).length, 1);
  assert.equal([first, second].filter(told).length, 1);
});

test('a shared act that finishes preparing after cancellation gives its turn back', { timeout: 60_000 }, async () => {
  const page = await open(a, '/new'), { data } = await a.call('whoami');
  await fill(a, page, 'Delayed');
  const shared = h.runtime.guards.shared, begin = shared.begin;
  const ready = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), caller = new AbortController();
  shared.begin = async function (...args) {
    const act = await begin.apply(this, args);
    ready.resolve();
    await resume.promise;
    return act;
  };
  try {
    const running = runAs({ agent: 'claude-code', source: 'declared', transport: 'mcp-http', taskId: data.taskId },
      () => withCallSignal(caller.signal, () => h.runtime.act({ page, kind: 'click', name: 'Publish' })));
    await Promise.race([ready.promise, running]);
    caller.abort();
    await assert.rejects(running, { code: 'USER_ABORTED' });
  } finally {
    shared.begin = begin;
    resume.resolve();
  }
  const retry = await click(a, page, 'Publish');
  assert.ok(retry.ok, retry.text);
  assert.deepEqual(state.posts, ['Delayed']);
});

test('stale basket: one task empties the basket another is paying for', async () => {
  const theirs = await open(b, '/basket');
  await click(b, theirs, 'Checkout');
  const mine = await open(a, '/basket');
  assert.ok((await click(a, mine, 'Empty basket')).ok);
  const paid = await click(b, theirs, 'Pay now');
  if (told(paid)) assert.match(paid.text, /Weekly update[^]*Empty basket/);
  assert.deepEqual(state.orders, [], 'nobody pays for a basket that is not the one they saw');
});

test('sign-out: one task leaves while the other works', async () => {
  const mine = await open(a, '/draft/1');
  await fill(a, mine, 'First line\nfrom A');
  const theirs = await open(b, '/posts');
  await click(b, theirs, 'Sign out');
  await click(a, mine, 'Save');
  assert.equal(state.signedIn, true);
  assert.equal(state.drafts[1], 'First line\r\nfrom A');
});

test('stale basket: also when only a script behind a harmless name emptied it', async () => {
  const theirs = await open(b, '/checkout'), mine = await open(a, '/mini');
  await b.call('snapshot', { page: theirs });
  await b.call('navigate', { page: theirs, url: h.base + '/mini' });
  await b.call('navigate', { page: theirs, url: h.base + '/checkout' });
  assert.ok((await click(a, mine, 'Start over')).ok);
  const paid = await click(b, theirs, 'Pay now');
  assert.equal(paid.data.code, 'CHANGED_BY_OTHER_TASK', paid.text);
  assert.match(paid.text, /Start over/);
  assert.deepEqual(state.orders, []);
  assert.ok((await click(b, theirs, 'Pay now')).ok, 'it was told, looked, and decides');
});

test('tasks on different things of one account never wait: ten posts at once, two drafts at once', async () => {
  const agents = await Promise.all(Array.from({ length: 10 }, (_, i) => h.agent(`writer-${i}`)));
  const pages = await Promise.all(agents.map(agent => open(agent, '/new')));
  await Promise.all(agents.map((agent, i) => fill(agent, pages[i], `Post ${i}`)));
  const replies = await Promise.all(agents.map((agent, i) => click(agent, pages[i], 'Publish')));
  assert.deepEqual(replies.map(reply => reply.data.code ?? 'ok'), Array(10).fill('ok'));
  assert.equal(new Set(state.posts).size, 10);
  const [one, two] = [await open(a, '/draft/1'), await open(b, '/draft/2')];
  assert.ok((await fill(a, one, 'mine')).ok && (await fill(b, two, 'yours')).ok);
  assert.ok((await click(b, two, 'Save')).ok && (await click(a, one, 'Save')).ok);
  assert.deepEqual(state.drafts, { 1: 'mine', 2: 'yours' });
});

test('reading what another task edits asks nobody, and the next call says what changed and by whom', async () => {
  const [mine, theirs] = [await open(a, '/draft/1'), await open(b, '/draft/1')];
  await fill(a, mine, 'First line, better');
  const read = await b.call('snapshot', { page: theirs });
  assert.ok(read.ok && read.data.warnings === undefined, read.text);
  await click(a, mine, 'Save');
  const next = await b.call('snapshot', { page: theirs });
  assert.ok(next.ok);
  assert.match(String(next.data.warnings), /Task "Weekly update" did this at .*Save.* on .*\/draft\/1, after you had read it/);
  assert.equal((await b.call('snapshot', { page: theirs })).data.warnings, undefined, 'once');
});

test('a claim by name keeps others off, is seen by them, and ends with the task', async () => {
  const theirs = await open(b, '/basket');
  const claimed = await b.call('tabs', { action: 'claim', page: theirs, object: 'basket', covers: ['/basket*', '/checkout'] });
  assert.ok(claimed.ok, claimed.text);
  const mine = await open(a, '/basket');
  const refused = await click(a, mine, 'Empty basket');
  assert.equal(refused.data.code, 'CLAIMED_BY_OTHER_TASK');
  assert.match(refused.text, /Task \\?"Shop order\\?" holds \\?"basket\\?" until/);
  assert.equal((await a.call('tabs', { action: 'claim', page: mine, object: 'Basket' })).data.code, 'CLAIMED_BY_OTHER_TASK');
  assert.deepEqual((await a.call('tabs')).data.claims.map((claim: { object: string; task: { name: string } }) => [claim.object, claim.task.name]), [['basket', 'Shop order']]);
  assert.ok((await a.call('snapshot', { page: mine })).ok, 'reading is free');
  const elsewhere = await open(a, '/draft/2');
  assert.ok((await fill(a, elsewhere, 'x')).ok && (await click(a, elsewhere, 'Save')).ok, 'and so is everything else');
  await click(b, theirs, 'Checkout');
  assert.ok((await click(b, theirs, 'Pay now')).ok);
  assert.deepEqual(state.orders, [['Paper', 'Pens']]);
  assert.deepEqual((await b.call('tabs', { action: 'release', object: 'basket' })).data.released, ['basket']);
  await a.call('navigate', { page: mine, action: 'reload' });
  assert.ok((await click(a, mine, 'Empty basket')).ok);
  assert.deepEqual(state.basket, []);
});

test('a person sees who holds what, takes it over, and never waits for a claim', async () => {
  const mine = await open(a, '/draft/1');
  await fill(a, mine, 'not saved');
  await a.call('tabs', { action: 'claim', page: mine, object: 'draft 1' });
  const { body } = await h.api('/api/claims');
  assert.deepEqual(body.claims.map((claim: { kind: string; object: string; task: { name: string } }) => [claim.kind, claim.object, claim.task.name]), [['named', 'draft 1', 'Weekly update'], ['form', 'Draft 1', 'Weekly update']]);
  const own = await open(b, '/draft/1');
  assert.equal((await fill(b, own, 'x')).data.code, 'CLAIMED_BY_OTHER_TASK');
  await runAs(LOCAL_UI_ACTOR, () => h.runtime.act({ page: own, kind: 'fill', name: 'Text', value: 'by hand' }));
  await runAs(LOCAL_UI_ACTOR, () => h.runtime.act({ page: own, kind: 'click', name: 'Save' }));
  assert.equal(state.drafts[1], 'by hand');
  assert.equal((await h.api(`/api/claims/${body.claims[0].id}/take`, {})).status, 200);
  const refused = await click(a, mine, 'Save');
  assert.equal(refused.data.code, 'CLAIMED_BY_OTHER_TASK', 'the task that had it finds it taken');
  assert.match(refused.text, /The user holds/);
  assert.equal((await h.api(`/api/claims/${body.claims[1].id}/take`, {})).status, 200);
  assert.equal((await fill(a, mine, 'again')).data.code, 'HUMAN_TAKEOVER');
  h.runtime.setTabTakeover(mine, false);
  assert.equal((await h.api(`/api/claims/${body.claims[0].id}/free`, {})).status, 200);
  assert.equal((await h.api('/api/claims/nothing/take', {})).status, 404);
});

test('what a task held is free when it ends', async () => {
  const mine = await open(a, '/draft/1'), theirs = await open(b, '/draft/1');
  await fill(a, mine, 'left behind');
  assert.equal((await fill(b, theirs, 'x')).data.code, 'CLAIMED_BY_OTHER_TASK');
  const { data } = await a.call('whoami');
  h.runtime.tasks!.finish(data.taskId, 'failed');
  const goesOn = await fill(b, theirs, 'goes on');
  assert.ok(goesOn.ok, goesOn.text);
});

test('one job is one task, however many connections it makes; another job is not', async () => {
  const call = async (job: string, tool: string, args: Record<string, unknown> = {}) => { const agent = await h.agent('script', { 'x-waymark-job': job }); try { return await agent.call(tool, args); } finally { await agent.close(); } };
  const page = (await call('Nightly report', 'tabs', { action: 'new', url: h.base + '/draft/1' })).data.id;
  assert.equal((await call('Nightly report', 'act', { page, kind: 'fill', name: 'Text', value: 'by the job' })).data.warnings, undefined);
  const second = (await call('Nightly report', 'tabs', { action: 'new', url: h.base + '/draft/1' })).data.id;
  const same = await call('Nightly report', 'act', { page: second, kind: 'fill', name: 'Text', value: 'same job, other tab' });
  assert.ok(same.ok, same.text);
  assert.equal((await call('Another job', 'act', { page, kind: 'scroll', direction: 'down' })).data.warnings?.length, 1, 'a tab of another task');
  const [one, again, other] = [await call('Nightly report', 'whoami'), await call('Nightly report', 'whoami'), await call('Another job', 'whoami')];
  assert.equal(one.data.taskId, again.data.taskId);
  assert.notEqual(one.data.taskId, other.data.taskId);
  assert.equal(h.runtime.tasks!.get(one.data.taskId)!.name, 'Nightly report');
});

const account = { profile: 'default', origin: 'https://x.test' };
const work = (shape: Work['shape'], now = '1', form = 'f'): Work => ({ shape, form, came: '1', now });

test('a crashed task holds nothing ten minutes after its last call', () => {
  let now = 1_000_000;
  const shared = new SharedWork(() => true, () => now);
  shared.saw('a', account, '/draft/1', now);
  assert.ok(shared.claim({ ...account, object: 'draft 1', covers: ['/draft/1'], taskId: 'a', taskName: 'A' }).held);
  now += HOLD_MS - 1;
  assert.ok(shared.inTheWay('b', account, ['/draft/1']) && shared.active('a'));
  shared.saw('a', account, '/draft/1', now);
  now += HOLD_MS - 1;
  assert.ok(shared.inTheWay('b', account, ['/draft/1']), 'a call renews it');
  now += 1;
  assert.equal(shared.inTheWay('b', account, ['/draft/1']), undefined);
  assert.equal(shared.active('a'), false);
  assert.deepEqual(shared.others('b', account), []);
});

test('a claim is about its paths, its site and its profile, and two that name different things agree', () => {
  const shared = new SharedWork();
  shared.claim({ ...account, object: 'draft 1', covers: ['/editor'], taskId: 'a', taskName: 'A' });
  assert.ok(shared.inTheWay('b', account, ['/editor?id=1']));
  for (const [elsewhere, address] of [[account, '/editor/2'], [{ ...account, profile: 'work' }, '/editor'], [{ ...account, origin: 'https://y.test' }, '/editor']] as const) assert.equal(shared.inTheWay('b', elsewhere, [address]), undefined);
  shared.claim({ ...account, object: 'draft 2', covers: ['/editor'], taskId: 'b', taskName: 'B' });
  assert.equal(shared.inTheWay('b', account, ['/editor']), undefined);
  assert.equal(shared.claim({ ...account, object: 'DRAFT 1', covers: ['/editor'], taskId: 'b', taskName: 'B' }).held, false);
});

test('which change bears on which act', () => {
  const change = (shape: Work['shape'], more: Partial<Change> = {}): Change => ({ ...account, ...work(shape), id: '1', taskId: 'a', taskName: 'A', what: 'click', address: '/x', sent: [], at: 100, ...more });
  const mine = (shape: Work['shape'], more: Partial<Work & { address: string; loadedAt: number; sensitive: boolean }> = {}) => ({ ...work(shape), address: '/x', loadedAt: 50, sensitive: false, ...more });
  const nothing = () => undefined, read = () => 50, readLater = () => 150;
  const cases: [string, Change, ReturnType<typeof mine>, (address: string) => number | undefined, string | undefined][] = [
    ['the same form, saved by another', change('object'), mine('object'), nothing, 'stale'],
    ['the same form, loaded after that', change('object'), mine('object', { loadedAt: 150 }), nothing, undefined],
    ['the same form with another content', change('object', { came: '2' }), mine('object'), nothing, 'tell'],
    ['two forms of one page', change('object', { form: 'g' }), mine('object'), nothing, undefined],
    ['the same new post twice', change('new'), mine('new'), nothing, 'stale'],
    ['two new posts', change('new', { now: '2' }), mine('new'), nothing, undefined],
    ['two payments from one page', change('new', { now: '2' }), mine('new', { sensitive: true }), nothing, 'tell'],
    ['the same entry of a list', change('item'), mine('item'), nothing, 'stale'],
    ['two entries of a list', change('item', { now: '2' }), mine('item'), nothing, undefined],
    ['everything deleted, then one entry', change('page'), mine('item'), nothing, 'stale'],
    ['a basket this task has read', change('page', { address: '/basket' }), mine('page'), read, 'stale'],
    ['a basket this task has not read', change('page', { address: '/basket' }), mine('page'), nothing, undefined],
    ['a basket it looked at again', change('page', { address: '/basket' }), mine('page'), readLater, undefined],
    ['one entry of a basket it has read', change('item', { address: '/basket' }), mine('page'), read, 'tell'],
    ['a new post, after the list changed', change('page', { address: '/posts' }), mine('new'), read, undefined],
    ['a request to an address it has read', change('page', { address: '/mini', sent: ['/basket'] }), mine('page'), address => address === '/basket' ? 50 : undefined, 'stale'],
    ['only the network says that something was sent', change('page', { weak: true }), mine('page'), nothing, 'tell'],
    ['signed out meanwhile', change('page', { session: true, address: '/any' }), mine('new'), nothing, 'stale']
  ];
  for (const [name, theirs, own, readAt, expected] of cases) assert.equal(bearsOn(theirs, own, readAt), expected, name);
});
