import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { answer } from '../src/app/due.js';
import { mountScheduleRoutes } from '../src/http/schedules.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { readPlan, written } from '../src/schedules/stored.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';
import { HOUR, MINUTE, plan } from './fixtures/scheduleLab.js';

// When a schedule runs, said in a sentence, wherever a plan is taken: what is answered, what is kept, what is refused.
const START = Date.parse('2026-12-28T00:30:00Z'), EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
const page = { name: 'Prices', url: 'https://shop.example/' };

async function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-when-api-')), clock = { now: START }, store = new ScheduleStore(join(dir, 'schedules.sqlite'), () => 'exit');
  const scheduler = new Scheduler(store, async () => ({ title: 't', text: 'text', url: page.url }), undefined, () => true, () => clock.now, MINUTE, { gapMs: 0, jitter: 0 });
  const app = express().use(express.json());
  mountScheduleRoutes(app, scheduler, async () => [], () => clock.now, undefined, undefined, undefined, () => 'Asia/Shanghai');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  t.after(async () => { server.close(); await scheduler.stop(); removeDir(dir); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/schedules`;
  const send = async (path = '', body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(base + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const item = async (id: string) => (await send()).body.items.find((one: { id: string }) => one.id === id);
  return { dir, store, scheduler, clock, send, item };
}

test('a schedule is made from a page and a sentence, and the answer says how that was understood', async t => {
  const { send, store, item } = await lab(t);
  const { status, body } = await send('', { ...page, when: '工作日 8:30' });
  assert.deepEqual([status, body.said, body.next], [200, 'Monday to Friday at 08:30 (Asia/Shanghai)', ['2026-12-29T00:30:00.000Z', '2026-12-30T00:30:00.000Z', '2026-12-31T00:30:00.000Z']]);
  assert.deepEqual(store.get(body.id), { ...page, enabled: true, timezone: 'Asia/Shanghai', time: '08:30', days: [1, 2, 3, 4, 5] });
  const listed = await item(body.id);
  assert.deepEqual([listed.said, listed.nextAt, listed.revision], [body.said, body.next[0], body.revision]);
  // The sentence stands for all fields about the time, and may name a zone.
  const other = (await send('', { ...page, name: 'other', time: '01:00', days: [1], interval: { unit: 'hours', every: 6 }, timezone: 'UTC', when: 'every day at 9:00 Tokyo time' })).body;
  assert.deepEqual([other.said, store.get(other.id).interval, store.get(other.id).timezone], ['every day at 09:00 (Asia/Tokyo)', undefined, 'Asia/Tokyo']);
  // The fields themselves are still taken, with less to write.
  const fields = (await send('', { ...page, name: 'fields', enabled: false, interval: { unit: 'minutes', every: 15 } })).body;
  assert.deepEqual([fields.said, store.get(fields.id).interval, store.get(fields.id).enabled], ['every 15 minutes from 2026-12-28 08:30 (Asia/Shanghai)', { unit: 'minutes', every: 15, anchor: '2026-12-28T00:30:00.000Z' }, false]);
  const daily = (await send('', { ...page, name: 'daily', time: '10:00', days: EVERY_DAY })).body;
  assert.equal(daily.said, 'every day at 10:00 (Asia/Shanghai)');
});

test('a sentence that says too little is refused with its code and two that work, and nothing is saved', async t => {
  const { send, store } = await lab(t);
  const { status, body } = await send('', { ...page, when: 'every day' });
  assert.deepEqual([status, body.code, body.examples.length, store.list().length], [409, 'NO_TIME', 2, 0]);
  assert.ok(body.error.endsWith(`Try: ${body.examples[0]}; or: ${body.examples[1]}.`), body.error);
  for (const example of body.examples) assert.ok((await send('/when', { text: example })).body.said, example);
  assert.deepEqual([(await send('', page)).body.code, (await send('', { ...page, when: '' })).body.code], ['NO_WHEN', 'EMPTY']);
  assert.deepEqual(await send('', { ...page, when: 7 }).then(({ status, body }) => [status, body.error]), [400, 'Invalid schedule field: request']);
});

test('another time is one sentence: the rest stays, a stale revision is refused, and a running interval is not begun anew', async t => {
  const { send, store, clock } = await lab(t);
  const { id, revision } = (await send('', { ...page, when: 'every 6 hours', limitMinutes: 2 })).body;
  clock.now += 50 * MINUTE;
  const kept = { ...page, enabled: true, limitMinutes: 2, timezone: 'Asia/Shanghai' };
  // A form sends the whole plan, a program the same without the beginning.
  const same = (await send(`/${id}`, { ...kept, revision, interval: { unit: 'hours', every: 6 } })).body;
  assert.equal(store.get(id).interval!.anchor, '2026-12-28T00:30:00.000Z');
  const moved = (await send(`/${id}`, { when: 'every day at 7:00' })).body;
  assert.deepEqual(store.get(id), { ...kept, time: '07:00', days: EVERY_DAY });
  assert.notEqual(moved.revision, same.revision);
  assert.match((await send(`/${id}`, { when: 'every day at 8:00', revision })).body.error, /Schedule changed/);
  assert.deepEqual((await send(`/${id}`, { when: 'tomorrow at 9', enabled: false, revision: moved.revision })).body.next, ['2026-12-29T01:00:00.000Z']);
  assert.deepEqual([store.get(id).once, store.get(id).enabled], ['2026-12-29T01:00:00.000Z', false]);
});

test('another schedule is named as its owner names it, and each of the two says who comes after whom', async t => {
  const { send, item } = await lab(t);
  const first = (await send('', { ...page, when: 'every day at 8:00' })).body.id;
  const second = (await send('', { ...page, name: 'Report', when: 'after "Prices"' })).body;
  assert.deepEqual([second.said, second.next], ['after "Prices" succeeds', []]);
  const third = (await send('', { ...page, name: 'Clean', after: { schedule: 'Prices', on: 'end' } })).body;
  assert.deepEqual((await item(first)).followedBy.map(({ name }: { name: string }) => name).sort(), ['Clean', 'Report']);
  assert.deepEqual([(await item(third.id)).follows, (await item(third.id)).said], [{ schedule: first, name: 'Prices', state: 'on' }, 'after "Prices" ends']);
  await send(`/${first}/enabled`, { enabled: false });
  assert.equal((await item(second.id)).follows.state, 'off');
  await send(`/${first}/remove`, {});
  assert.equal((await item(second.id)).follows.state, 'trashed');
  const refused = await send('/when', { text: 'after "Prices"' });
  assert.equal(refused.body.problem.code, 'NO_SCHEDULE', 'one in the trash is not listed, so its name says nothing');
  await send(`/${first}/restore`, {});
  await send('', { ...page, when: 'every day at 9:00' });
  const twice = await send('', { ...page, name: 'Which', after: { schedule: 'Prices' } });
  assert.deepEqual([twice.status, twice.body.code, twice.body.about.ids.length], [409, 'SEVERAL_SCHEDULES', 2]);
  assert.equal((await send('/when', { text: 'after "Prices"' })).body.problem.code, 'SEVERAL_SCHEDULES');
});

test('a sentence is tried out before anything is saved, with what only this Waymark can know', async t => {
  const { send, dir, store } = await lab(t);
  assert.deepEqual((await send('/when', { text: '每 6 小时', timezone: 'UTC' })).body, {
    when: { interval: { unit: 'hours', every: 6, anchor: '2026-12-28T00:30:00.000Z' }, timezone: 'UTC' },
    said: 'every 6 hours from 2026-12-28 00:30 (UTC)', next: ['2026-12-28T06:30:00.000Z', '2026-12-28T12:30:00.000Z', '2026-12-28T18:30:00.000Z']
  });
  const a = (await send('', { ...page, name: 'A', when: 'every day at 8:00' })).body.id, b = (await send('', { ...page, name: 'B', when: 'after "A"' })).body.id;
  const circle = (await send('/when', { text: 'after "B"', id: a })).body.problem;
  assert.deepEqual([circle.code, circle.message, circle.about], ['CIRCLE', '"A" would set itself off: "A" runs after "B", "B" runs after "A".', { names: ['A', 'B'] }]);
  for (const example of circle.examples) assert.ok((await send('/when', { text: example })).body.said, example);
  assert.equal((await send('/when', { text: 'after "B"' })).body.said, 'after "B" succeeds', 'for a new one it is none');
  assert.equal((await send(`/${a}`, { when: 'after "B"' })).body.code, 'CIRCLE', 'and saving says the same');
  assert.deepEqual([store.get(a).time, store.get(b).after], ['08:00', { schedule: a, on: 'success' }]);
  const folder = join(dir, 'in');
  assert.equal((await send('/when', { text: `when a csv arrives in "${folder}"` })).body.problem.code, 'NO_SUCH_FOLDER');
  mkdirSync(folder);
  for (const name of ['a.csv', 'b.csv', 'c.txt']) writeFileSync(join(folder, name), 'x');
  const arrives = (await send('/when', { text: `when a csv arrives in "${folder}"` })).body;
  assert.deepEqual([arrives.when.arrives, arrives.next, arrives.there], [{ folder, pattern: '*.csv' }, [], 2]);
  assert.equal((await send('/when', { text: 'x'.repeat(1001) })).status, 400);
});

test('what an earlier Waymark reads in the store of this one: every plan has a time it knows, and none runs by it soon', () => {
  const kinds = { once: { once: '2026-12-29T01:00:00.000Z' }, after: { after: { schedule: 'x', on: 'success' as const } }, arrives: { arrives: { folder: join(tmpdir(), 'in'), pattern: '*.csv' } }, minutes: { interval: { unit: 'minutes' as const, every: 90, anchor: '2026-12-28T00:30:00.000Z' } } };
  const known = Object.fromEntries(Object.entries(kinds).map(([kind, time]) => {
    const kept = plan(time), text = written(kept);
    assert.deepEqual(readPlan(text), kept, kind);
    const { when, interval } = JSON.parse(text);
    assert.deepEqual(when, kind === 'minutes' ? { interval: kept.interval } : time);
    return [kind, `${interval.every} ${interval.unit} from ${interval.anchor}`];
  }));
  assert.deepEqual(known, { once: '3650 days from 2026-12-29T01:00:00.000Z', after: '3650 days from 2999-01-01T00:00:00.000Z', arrives: '3650 days from 2999-01-01T00:00:00.000Z', minutes: '2 hours from 2026-12-28T00:30:00.000Z' });
  for (const old of [plan(), plan({ interval: { unit: 'days', every: 2, anchor: '2026-12-28T00:30:00.000Z' } })]) assert.equal(written(old), JSON.stringify(old), 'what it knew lies there as it did, so its revision is the same');
});

test('the runner of the operating system hears how often to ask, and that a schedule is in the trash', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-when-due-')), config = join(dir, 'config.json'), before = process.env.WAYMARK_CONFIG;
  writeFileSync(config, JSON.stringify({ settingsFile: join(dir, 'settings.json'), browser: { userDataDir: join(dir, 'profile') }, audit: { directory: join(dir, 'audit') } }));
  process.env.WAYMARK_CONFIG = config;
  t.after(() => { if (before === undefined) delete process.env.WAYMARK_CONFIG; else process.env.WAYMARK_CONFIG = before; removeDir(dir); });
  mkdirSync(join(dir, 'tasks')); mkdirSync(join(dir, 'in'));
  const store = new ScheduleStore(join(dir, 'tasks', `schedules-${answer('').instance}.sqlite`), () => 'exit');
  const anchor = '2026-12-28T00:07:00.000Z', every = (count: number) => ({ interval: { unit: 'minutes' as const, every: count, anchor } });
  const daily = store.save(plan({ name: 'daily', time: '01:20' }), START);
  for (const [name, time] of Object.entries({ hours: { interval: { unit: 'hours' as const, every: 6, anchor } }, quarter: every(15), seven: every(7), ninety: every(90), once: { once: '2026-12-29T01:40:00.000Z' }, after: { after: { schedule: daily, on: 'success' as const } }, arrives: { arrives: { folder: join(dir, 'in') } } })) store.save(plan({ name, ...time }), START);
  const asked = Object.fromEntries(store.list().map(({ name }) => { const { minute, every } = answer(name, {}, START).plan!; return [name, [minute, every]]; }));
  assert.deepEqual(asked, { daily: [20, 60], hours: [7, 60], quarter: [7, 15], seven: [asked.seven[0], 5], ninety: [7, 30], once: [40, 60], after: [0, 60], arrives: [0, 5] });
  store.trash(daily, START);
  for (const target of ['daily', daily]) assert.throws(() => answer(target, { due: true }, START), (error: { code?: string; message: string }) => error.code === 'IN_TRASH' && error.message.includes(`waymark schedules restore ${daily}`));
  assert.deepEqual([answer('after', { due: true }, START + HOUR).message], ['It runs after "daily", which has not ended since.']);
  store.close();
});

test('a limited token tries out sentences, sees no schedules of others in the answer, and watches no folder', async t => {
  const server = await accessServer({ access: 'token' });
  t.after(() => server.close());
  const master = server.master(), made = await server.send('/api/tokens', { token: master, body: { name: 'guest', scopes: ['read'], profiles: ['work'] } }), guest: string = made.body.token;
  assert.ok(guest, made.text);
  await server.send('/api/schedules', { token: master, body: { ...page, name: 'Hidden', when: 'every day at 8:00' } });
  const ask = (text: string) => server.send('/api/schedules/when', { token: guest, body: { text } });
  assert.deepEqual([(await ask('every day at 8:00')).status, (await ask('every day at 8:00')).body.next.length], [200, 3]);
  const named = await ask('after "Hidden"');
  assert.deepEqual([named.body.problem.code, named.body.problem.about], ['NO_SCHEDULE', { name: 'Hidden', known: [] }], 'not even that there is one of that name');
  assert.equal((await ask(`when a file arrives in "${tmpdir()}"`)).status, 403);
  // An agent asks for the same through its tool.
  const agent = await server.call(master, 'schedules', { action: 'create', plan: { ...page, name: 'By an agent', when: 'in 2 hours' } });
  assert.deepEqual([agent.error, agent.value.said?.startsWith('once on '), agent.value.next?.length], [false, true, 1], JSON.stringify(agent.value));
  const unclear = await server.call(master, 'schedules', { action: 'create', plan: { ...page, name: 'Unclear', when: 'sometimes' } });
  assert.deepEqual([unclear.error, unclear.value.code, unclear.value.reason, unclear.value.examples?.length], [true, 'USAGE', 'NOT_UNDERSTOOD', 2], JSON.stringify(unclear.value));
});
