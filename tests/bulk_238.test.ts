import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { AuditEvent } from '../src/audit/AuditEvent.js';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { BulkJobs, type BulkItem, type BulkJob } from '../src/tasks/BulkJobs.js';
import { accessServer } from './fixtures/accessServer.js';
import { chromeServer } from './fixtures/chromeServer.js';

// #238: one act on several things. The server judges each when its turn comes, names what it kept and why, and finishes
// whoever has gone meanwhile.
const CONSOLE = { 'x-waymark-local-settings': 'console' };
const DAILY = { time: '09:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], enabled: true };
let s: Awaited<ReturnType<typeof accessServer>>;
before(async () => { s = await accessServer(); });
const opened: Array<{ close(): void }> = [];
after(() => { for (const db of opened) db.close(); return s?.close(); });

const post = async (path: string, body: object = {}) => { const answer = await s.send(path, { headers: CONSOLE, body }); assert.equal(answer.status, 200, answer.text); return answer.body; };
const jobs = async (): Promise<BulkJob[]> => (await s.send('/api/bulk')).body.jobs;
/** The result as somebody finds it who comes back later. */
const ended = async (kind: string): Promise<BulkJob> => { for (;;) { const job = (await jobs()).find(item => item.kind === kind)!; if (job.endedAt) return job; await wait(5); } };
const act = async (kind: string, name: string, items: Array<{ id: string; name?: string }>, options = {}) => { await post('/api/bulk', { kind, act: name, items, options }); return await ended(kind); };
const keptOf = ({ items }: { items: BulkItem[] }) => items.filter(({ state }) => state === 'kept').map(({ name, reason }) => [name, reason]);
const doneOf = ({ items }: { items: BulkItem[] }) => items.filter(({ state }) => state === 'done').map(({ id }) => id);
const ledger = async (action: string, of: (event: AuditEvent) => unknown) => (await s.audit.read('', event => event.action === action)).map(event => [event.actor?.source, of(event)]);
const detail = (event: AuditEvent) => event.detail as Record<string, any>;

test('20 schedules paused, 3 of them kept: each is named with its reason, those 3 can be tried again alone, and it can be taken back', async () => {
  const ids: string[] = [];
  for (let n = 0; n < 20; n++) ids.push((await post('/api/schedules', { ...DAILY, name: `Plan ${n}`, url: `https://a.test/${n}`, enabled: n !== 4 })).id);
  const list = async () => (await s.send('/api/schedules')).body.items as Array<{ id: string; enabled: boolean; nextAt?: string }>;
  // One runs just now, one is paused already, one is in the trash.
  const db = await openSchedules();
  db.prepare('UPDATE plans SET active=? WHERE id=?').run('some-run', ids[7]);
  await post(`/api/schedules/${ids[11]}/remove`);
  const items = [...ids.map((id, n) => ({ id, name: `Plan ${n}` })), { id: 'gone-meanwhile', name: 'Old prices' }];

  const looked = await post('/api/bulk', { kind: 'schedules', act: 'pause', items, look: true });
  assert.equal(looked.items.filter((item: BulkItem) => item.reason).length, 4);
  assert.equal((await list()).filter(({ enabled }) => enabled).length, 18, 'looking does nothing');

  const job = await act('schedules', 'pause', items);
  assert.deepEqual(keptOf(job), [['Plan 4', 'already'], ['Plan 7', 'running'], ['Plan 11', 'in-trash'], ['Old prices', 'gone']]);
  assert.equal(doneOf(job).length, 17);
  assert.deepEqual((await list()).filter(({ enabled }) => enabled).map(({ id }) => id), [ids[7]]);

  db.prepare('UPDATE plans SET active=NULL WHERE id=?').run(ids[7]);
  await post(`/api/schedules/${ids[11]}/restore`);
  const again = await act('schedules', 'pause', job.items.filter(({ state, reason }) => state === 'kept' && reason !== 'already' && reason !== 'gone'));
  assert.deepEqual([doneOf(again), keptOf(again)], [[ids[7], ids[11]], []]);
  assert.deepEqual((await jobs()).map(({ id }) => id), [again.id], 'the next result takes the place of the last');

  // Back as it was, for exactly those the act changed.
  await post(`/api/bulk/${again.id}/undo`);
  const back = await ended('schedules');
  assert.deepEqual([back.act, doneOf(back), back.canUndo], ['undo-pause', [ids[7], ids[11]], false]);
  assert.deepEqual((await list()).filter(({ enabled }) => enabled).map(({ id }) => id).sort(), [ids[7], ids[11]].sort());
  assert.equal((await list()).every(({ enabled, nextAt }) => enabled === Boolean(nextAt)), true);

  const paused = await ledger('schedule.pause', event => detail(event).scheduleId);
  assert.deepEqual(paused.map(([source]) => source), Array(19).fill('local-ui'));
  assert.equal(new Set(paused.map(([, id]) => id)).size, 19, 'once for each');
  await post(`/api/bulk/${back.id}/dismiss`);
  assert.deepEqual(await jobs(), []);
});

test('schedules go to the trash together and come back with their runs; what is in it neither runs nor is listed', async () => {
  const [a, b] = [(await post('/api/schedules', { ...DAILY, name: 'Keep me', url: 'https://b.test/a' })).id, (await post('/api/schedules', { ...DAILY, name: 'And me', url: 'https://b.test/b' })).id];
  const db = await openSchedules();
  db.prepare("INSERT INTO runs VALUES('0c6b7d0e-6b0f-4b27-9d53-5b1f0f9a0001',?,'x',1,?)").run(a, JSON.stringify({ status: 'succeeded', at: '2026-12-25T00:00:00.000Z', run: 'r', message: 'ok' }));
  assert.deepEqual(keptOf(await act('schedules', 'trash', [{ id: a }, { id: b }])), []);
  const listed = (await s.send('/api/schedules')).body;
  assert.equal(listed.items.some(({ id }: { id: string }) => [a, b].includes(id)), false);
  assert.deepEqual(listed.trash.map(({ name }: { name: string }) => name), ['And me', 'Keep me']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM plans WHERE id IN (?,?) AND due IS NULL').get(a, b)!.n, 2);
  for (const path of ['run', 'enabled', 'stop']) {
    const refused = await s.send(`/api/schedules/${a}/${path}`, { headers: CONSOLE, body: path === 'enabled' ? { enabled: true } : {} });
    assert.deepEqual([refused.status, refused.body.error], [409, 'This schedule is in the trash. Restore it first.'], path);
  }
  assert.equal((await s.send(`/api/schedules/${b}/purge`, { headers: CONSOLE, body: {} })).status, 200);
  assert.deepEqual(keptOf(await act('schedules', 'restore', [{ id: a, name: 'Keep me' }, { id: b, name: 'And me' }])), [['And me', 'gone']]);
  const { items } = (await s.send('/api/schedules')).body, back = items.find(({ id }: { id: string }) => id === a);
  assert.deepEqual([back.enabled, Boolean(back.nextAt), back.last.status], [true, true, 'succeeded']);
  assert.equal((await s.send(`/api/schedules/${a}/purge`, { headers: CONSOLE, body: {} })).status, 409, 'only what is in the trash is deleted for good');
});

test('accounts: a group for several and back to the one each had, the trash with those in use set apart, an export of some', async () => {
  for (const name of ['shop-a', 'shop-b', 'shop-c', 'shop-d']) await post('/api/profiles', { name });
  await s.send('/api/profiles/shop-b', { method: 'PATCH', headers: CONSOLE, body: { group: 'old' } });
  const all = ['shop-a', 'shop-b', 'shop-c', 'default', 'never-there'].map(id => ({ id }));
  const grouped = await act('accounts', 'group', all, { group: ' shops ' });
  assert.deepEqual([doneOf(grouped), keptOf(grouped)], [['shop-a', 'shop-b', 'shop-c'], [['default', 'default-profile'], ['never-there', 'gone']]]);
  const groups = async () => Object.fromEntries((await s.send('/api/settings')).body.profiles.filter(({ name }: { name: string }) => name.startsWith('shop-')).map(({ name, group }: { name: string; group?: string }) => [name, group]));
  assert.deepEqual(await groups(), { 'shop-a': 'shops', 'shop-b': 'shops', 'shop-c': 'shops', 'shop-d': undefined });
  await post(`/api/bulk/${grouped.id}/undo`); await ended('accounts');
  assert.deepEqual(await groups(), { 'shop-a': undefined, 'shop-b': 'old', 'shop-c': undefined, 'shop-d': undefined });

  // An agent is at work in one, a tab stands open in another.
  const { id: tab } = await runAs(LOCAL_UI_ACTOR, () => s.runtime.tabs('new', undefined, 'https://a.test/', { profile: 'shop-c' })) as { id: number };
  const chosen = ['shop-a', 'shop-b', 'shop-c'].map(id => ({ id }));
  const looked = (await post('/api/bulk', { kind: 'accounts', act: 'trash', items: chosen, look: true })).items as BulkItem[];
  assert.deepEqual(looked.map(({ id, reason }) => [id, reason]), [['shop-a', undefined], ['shop-b', undefined], ['shop-c', 'open-tabs']]);
  const trashed = await act('accounts', 'trash', chosen);
  assert.deepEqual([doneOf(trashed), keptOf(trashed)], [['shop-a', 'shop-b'], [['shop-c', 'open-tabs']]]);
  assert.deepEqual((await s.send('/api/profiles/trash')).body.trash.map(({ name }: { name: string }) => name).sort(), ['shop-a', 'shop-b']);
  await post(`/api/bulk/${trashed.id}/undo`);
  assert.deepEqual(keptOf(await ended('accounts')), []);
  await runAs(LOCAL_UI_ACTOR, () => s.runtime.tabs('close', tab));

  assert.deepEqual(await ledger('profile.group', event => `${detail(event).profile} ${detail(event).group}`), [['local-ui', 'shop-b old'], ...['a', 'b', 'c'].map(x => ['local-ui', `shop-${x} shops`]), ['local-ui', 'shop-a '], ['local-ui', 'shop-b old'], ['local-ui', 'shop-c ']]);
  assert.deepEqual(await ledger('profile.trash', event => detail(event).profile), [['local-ui', 'shop-a'], ['local-ui', 'shop-b']]);

  const some = (await s.send('/api/profiles/export?profiles=shop-a,shop-b')).body;
  assert.deepEqual([some.profiles.map(({ name }: { name: string }) => name), some.groups, some.templates], [['shop-a', 'shop-b'], ['old'], []]);
});

test('a second act on the same kind waits for the first; wrong requests change nothing; a limited token has no part in it', async () => {
  let go!: () => void, done = 0;
  const gate = new Promise<void>(open => { go = open; });
  const own = new BulkJobs({ things: { nameOf: id => id.toUpperCase(), acts: { move: { run: async () => { await gate; done++; }, undo: () => undefined } } } });
  const first = own.start('things', 'move', [{ id: 'a' }, { id: 'b' }, { id: 'a' }]);
  assert.deepEqual([first.endedAt, first.items.map(({ name, state }) => `${name} ${state}`)], [undefined, ['A waiting', 'B waiting']], 'it answers before it is done, and each thing is there once');
  assert.throws(() => own.start('things', 'move', [{ id: 'c' }]), { code: 'CONFLICT' });
  for (const early of [() => own.dismiss(first.id), () => own.undo(first.id)]) assert.throws(early, /still at work/);
  // Waymark ends: what is at hand is finished, the rest is named as kept.
  const stopped = own.stop(); go(); await stopped;
  assert.deepEqual([done, first.items.map(({ state, reason }) => reason ?? state)], [1, ['done', 'stopped']]);

  const ids = (await s.send('/api/schedules')).body.items.map(({ id }: { id: string }) => ({ id }));
  for (const wrong of [{}, { kind: 'proxies', act: 'pause', items: ids }, { kind: 'schedules', act: 'explode', items: ids }, { kind: 'schedules', act: 'constructor', items: ids }, { kind: 'schedules', act: 'pause', items: [] }, { kind: 'schedules', act: 'pause', items: ['x'] }, { kind: 'accounts', act: 'group', items: [{ id: 'shop-a' }] }]) {
    assert.equal((await s.send('/api/bulk', { headers: CONSOLE, body: wrong })).status, 400, JSON.stringify(wrong));
  }
  const { token } = await post('/api/tokens', { name: 'agent', scopes: ['read', 'act'], profiles: ['work'] });
  assert.equal((await s.send('/api/bulk', { token })).status, 403);
  assert.equal((await s.send('/api/bulk', { token, body: { kind: 'schedules', act: 'pause', items: ids } })).status, 403);
});

test('runs asked for together start as there is room, one by one on a site; an exit for several accounts is never one named node', async () => {
  const waymark = await chromeServer({ '/a': 'Prices of today are here and there.', '/b': 'Another page with some text.', '/c': 'The third of them has text as well.' });
  try {
    const send = async (path: string, body?: object) => { const res = await fetch(`${waymark.base}${path}`, { headers: { 'content-type': 'application/json', ...CONSOLE }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }); return await res.json() as any; };
    const items: Array<{ id: string }> = [];
    for (const path of ['/a', '/b', '/c']) items.push({ id: (await send('/api/schedules', { ...DAILY, enabled: false, name: path, url: waymark.site + path })).id });
    await send('/api/bulk', { kind: 'schedules', act: 'run', items });
    const list = async () => (await send('/api/schedules')).items as Array<{ id: string; asked?: true; last?: { status: string; at: string } }>;
    let now = await list();
    assert.ok(now.filter(({ asked }) => asked).length >= 1, 'one site, one at a time: the others wait in line');
    // The next one is called off by the stop button, as a run is.
    const waiting = now.filter(({ asked }) => asked).at(-1)!;
    assert.equal((await send(`/api/schedules/${waiting.id}/stop`, {})).stopped, true);
    for (const end = Date.now() + 20_000; now.filter(({ last }) => last?.status === 'succeeded').length < 1 && Date.now() < end; now = await list()) await wait(50);
    assert.ok(now.some(({ last }) => last?.status === 'succeeded'), JSON.stringify(now.map(({ last }) => last)));
    assert.equal(now.find(({ id }) => id === waiting.id)!.last, undefined);

    // One that is gone is not made again by giving it an exit, and one node by name serves one account.
    await send('/api/profiles', { name: 'shop-d' });
    const exit = async (node: string) => await send('/api/bulk', { kind: 'accounts', act: 'exit', items: [{ id: 'shop-d' }, { id: 'never-there', name: 'Old shop' }], options: { node } });
    await exit('direct');
    let result: BulkJob;
    do { await wait(10); result = (await send('/api/bulk')).jobs.find(({ kind }: BulkJob) => kind === 'accounts'); } while (!result.endedAt);
    assert.deepEqual([doneOf(result), keptOf(result)], [['shop-d'], [['Old shop', 'gone']]]);
    assert.deepEqual([waymark.config.profiles?.['shop-d'].proxy, Object.hasOwn(waymark.config.profiles!, 'never-there')], ['direct', false]);
    assert.match((await exit('HK 01')).error, /One named node serves one account/);
    const told = await waymark.runtime.audit.read('', event => event.action === 'profile.configure');
    assert.deepEqual(told.map(event => [event.actor?.source, event.detail]), [['local-ui', { profile: 'shop-d', changed: ['proxy'] }]]);
  } finally { await waymark.close(); }
});

/** The file of the schedules, for what cannot be brought about from outside in a moment. */
async function openSchedules() {
  const { DatabaseSync } = await import('node:sqlite'), { readdirSync } = await import('node:fs'), { join } = await import('node:path');
  const dir = s.config.taskDirectory!, db = new DatabaseSync(join(dir, readdirSync(dir).find(name => /^schedules-.*\.sqlite$/.test(name))!));
  db.exec('PRAGMA busy_timeout=2000');
  opened.push(db);
  return db;
}
