import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AuditEvent } from '../src/audit/AuditEvent.js';
import { NetStore } from '../src/audit/netlog/NetStore.js';
import { redactBody } from '../src/audit/netlog/redact.js';
import type { ExchangeRow } from '../src/audit/netlog/rows.js';
import { fieldsOfAddress, fieldsOfBody } from '../src/browser/netlog/sentFields.js';
import { countSteps, requestsOfStep, windowsOf, type StepWindow } from '../src/browser/netlog/stepRequests.js';
import { removeDir } from './fixtures/removeDir.js';

// b79: whoever looks at a task sees with each step what it asked the site for, what was sent, and what was refused.

const NOW = Date.now() - 60_000;
function record(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-steps-')), store = new NetStore(root, () => ({ enabled: true, retentionDays: 14, maxMb: 512, maxBodyKb: 256, keepSignedIn: [] }));
  t.after(async () => { await store.flush(); removeDir(root); });
  const visit = store.newId();
  store.append({ id: visit, k: 'v', at: NOW, profile: 'default', target: 'T', tab: 3, url: 'https://form.example/' });
  const add = async (at: number, more: Partial<ExchangeRow> & { url: string }, sent?: { body: string | Buffer; type?: string }, answer?: string) => {
    const kept = sent && redactBody(Buffer.from(sent.body), { type: sent.type });
    return store.append({ k: 'x', at: NOW + at, profile: 'default', target: 'T', tab: 3, visit, from: 'page', type: 'Fetch', method: 'GET', status: 200, by: 'https://form.example/:3',
      ...(sent?.type ? { sent: { 'Content-Type': sent.type } } : {}), ...(kept ? { body: await store.body(kept.body, { text: kept.text }) } : {}), ...(answer === undefined ? {} : { answer: await store.body(Buffer.from(answer), { text: true }) }), ...more });
  };
  const step: StepWindow = { id: 'click', since: NOW + 1000, from: NOW + 1200, until: NOW + 9000, page: 3, target: 'T' };
  return { root, store, visit, add, step };
}

test('b79 the request of a step has its fields and its refusal; what the page did of itself stands apart, with the reason', async t => {
  const { root, store, add, step } = record(t);
  await add(1100, { url: 'https://form.example/late-from-before' });
  await add(2000, { url: 'https://api.example/submit', type: 'Preflight', method: 'OPTIONS' });
  const submit = await add(2001, { url: 'https://api.example/submit?lang=pt', method: 'POST', status: 403 }, { body: '{"city":"Lisbon","note":"","password":"hunter2hunter2"}', type: 'application/json' }, '{"error":{"code":"restricted"}}');
  await add(2100, { url: 'https://api.example/next', status: 500 });
  await add(2002, { url: 'https://form.example/collect', type: 'Ping', method: 'POST', status: 204 }, { body: 'x' });
  await add(2003, { url: 'https://stats.example/hit', by: 'https://cdn.stats.example/tag.js:1' });
  await add(2004, { url: 'https://form.example/work', from: 'worker' });
  for (let beat = 0; beat < 8; beat++) await add(500 + beat * 700, { url: `https://form.example/alive?n=${beat}` });
  await add(2300, { url: 'https://form.example/gone.png', type: 'Image', status: 404 });
  await add(2301, { url: 'https://form.example/there.png', type: 'Image' });
  await add(2302, { url: 'https://form.example/favicon.ico', type: 'Other', by: undefined });
  await add(2400, { url: 'https://form.example/other-tab', target: 'U', tab: 4 });
  await add(20_000, { url: 'https://form.example/much-later' });
  await store.flush();

  const { requests, apart, files } = await requestsOfStep(root, [step], step.id), place = (list: typeof requests) => list.map(({ url, why, status }) => [new URL(url).host + new URL(url).pathname, why ?? status]);
  assert.deepEqual(place(requests), [['api.example/submit', 403], ['api.example/next', 500], ['form.example/gone.png', 404]]);
  assert.deepEqual(requests.map(({ id, first, refused }) => [id === submit, first, refused]), [[true, true, true], [false, undefined, true], [false, undefined, true]], 'the first one that was refused is marked');
  const [sent] = requests;
  assert.deepEqual(sent.fields.map(({ name, kind, empty, value, address }) => [name, kind, empty ?? false, name === 'password' ? /^\*\*\*14#[0-9a-f]{4}$/.test(value!) : value, address ?? false]),
    [['lang', 'text', false, 'pt', true], ['city', 'text', false, 'Lisbon', false], ['note', 'text', true, undefined, false], ['password', 'text', false, true, false]], 'as in the record, where a secret is masked');
  assert.deepEqual([sent.url, sent.said], ['https://api.example/submit', '{"error":{"code":"restricted"}}']);
  assert.deepEqual(place(apart).filter(([, why]) => why !== 'repeats'), [['form.example/late-from-before', 'before'], ['form.example/collect', 'beacon'], ['stats.example/hit', 'other_site'], ['form.example/work', 'worker']]);
  assert.equal(apart.filter(({ why, url }) => why === 'repeats' && url === 'https://form.example/alive').length, 7);
  assert.deepEqual(apart.find(({ why }) => why === 'beacon')!.unread, { size: 1 });
  assert.equal(files, 2);
  assert.deepEqual(await countSteps(root, [step, { ...step, id: 'quiet', since: NOW + 30_000, from: NOW + 30_000, until: NOW + 40_000 }], undefined), { click: { requests: 3, refused: 3 } }, 'a step that set off nothing is not there');
});

test('b79 asking for the same three times is no clock, and a step may ask out of turn', async t => {
  const { root, store, add, step } = record(t);
  for (const at of [500, 1500, 2500]) await add(at, { url: 'https://form.example/more' });
  await add(3000, { url: 'https://form.example/alive', method: 'POST' });
  for (const at of [100, 5100, 10_100, 15_100, 20_100]) await add(at, { url: 'https://form.example/alive' });
  await add(3100, { url: 'https://form.example/alive' });
  await store.flush();
  const { requests, apart } = await requestsOfStep(root, [step], step.id);
  assert.deepEqual([requests.map(({ url, method, at }) => [method, url.split('/').at(-1), Date.parse(at) - NOW]), apart.map(({ at }) => Date.parse(at) - NOW)],
    [[['GET', 'more', 1500], ['GET', 'more', 2500], ['POST', 'alive', 3000], ['GET', 'alive', 3100]], [5100]]);
});

test('b79 an agent that does the same for one thing after the other, in even steps, has sent each of them', async t => {
  const { root, store, add } = record(t), steps = [0, 1, 2, 3, 4].map((n): StepWindow => ({ id: `click ${n}`, since: NOW + n * 5000, from: NOW + n * 5000, until: NOW + (n + 1) * 5000, page: 3, target: 'T' }));
  for (const { since } of steps) { await add(since - NOW + 900, { url: 'https://form.example/save', method: 'POST' }); await add(since - NOW + 910, { url: 'https://form.example/save', method: 'POST' }); }
  for (let beat = 0; beat < 12; beat++) await add(beat * 2000, { url: 'https://form.example/alive' });
  await store.flush();
  assert.deepEqual(await countSteps(root, steps, ['click 1', 'click 4']), { 'click 1': { requests: 2, refused: 0 }, 'click 4': { requests: 2, refused: 0 } });
});

test('b79 a token sees the steps in its own profiles, and nothing where tasks are kept apart', async t => {
  const { root, store, add, step } = record(t);
  await add(2000, { url: 'https://api.example/submit' });
  await store.flush();
  assert.deepEqual([await countSteps(root, [step], undefined, { profiles: ['shop'] }), await countSteps(root, [step], undefined, { none: true }), (await requestsOfStep(root, [step], step.id, { profiles: ['shop'] })).requests], [{}, {}, []]);
  assert.deepEqual(await countSteps(root, [step], undefined, { profiles: ['default'] }), { click: { requests: 1, refused: 0 } });
});

test('b79 fields of a form, of parts with a file, and of what nobody can read', () => {
  const told = (body: string | Buffer, type?: string) => fieldsOfBody(Buffer.from(body), type)?.map(({ name, kind, empty, value }) => [name, kind, empty ? '' : value]);
  assert.deepEqual(told('city=S%C3%A3o+Paulo&note=&agree', 'application/x-www-form-urlencoded; charset=UTF-8'), [['city', 'text', 'São Paulo'], ['note', 'text', ''], ['agree', 'text', '']]);
  assert.deepEqual(told('{"a":{"b":[1,null,{"c":true}],"d":[],"e":{}}}'), [['a.b.0', 'number', '1'], ['a.b.1', 'nothing', ''], ['a.b.2.c', 'yes_no', 'true'], ['a.d', 'list', ''], ['a.e', 'group', '']]);
  const parts = ['--b1', 'Content-Disposition: form-data; name="title"', '', 'Três dias', '--b1', 'Content-Disposition: form-data; name="photo"; filename="mar.png"', 'Content-Type: image/png', '', '\u0000\u0001', '--b1', 'Content-Disposition: form-data; name="none"; filename=""', '', '', '--b1--', ''].join('\r\n');
  assert.deepEqual(told(parts, 'multipart/form-data; boundary=b1'), [['title', 'text', 'Três dias'], ['photo', 'file', 'mar.png'], ['none', 'file', '']]);
  assert.deepEqual([told(Buffer.from([0, 255, 3, 9])), told('just words'), told('"text"'), told('{"cut":')], [undefined, undefined, undefined, undefined]);
  assert.deepEqual(fieldsOfAddress('https://a.example/x?q=a%20b&page=#top'), [{ name: 'q', kind: 'text', value: 'a b', address: true }, { name: 'page', kind: 'text', empty: true, address: true }]);
});

let sequence = 0;
const event = (action: string, end: number, durationMs: number | undefined, more: Partial<AuditEvent> = {}): AuditEvent => ({ id: `${action}${++sequence}`, sequence, timestamp: new Date(NOW + end).toISOString(), session: 's', run: 'r1', pageId: 3, action, status: 'success', durationMs, ...more });

test('b79 the time of a step goes to the next one that does something on its tab, and begins when its input could', () => {
  const click = event('click', 2000, 1500, { detail: { pacedMs: 400 } }), look = event('snapshot', 2500, 100), batch = event('batch', 6000, 5900), fill = event('fill', 5000, 300);
  const elsewhere = event('click', 2600, 100, { pageId: 4 }), before = event('click', 2700, 100, { run: 'r0' }), idle = event('idle.scroll', 9000, 500), opened = event('tabs.new', 300, undefined);
  const timeline = [opened, click, look, elsewhere, before, fill, batch], told = (id: string) => { const { since, from, until } = windows.find(window => window.id === id)!; return [since, from, until].map(at => at - NOW); };
  const windows = windowsOf(timeline, [{ ...click }, idle], ({ run }) => run === 'r1' ? 'T' : undefined);
  assert.deepEqual(windows.map(({ id }) => id), [opened, click, elsewhere, before, fill].map(({ id }) => id), 'neither a look nor the whole of a batch');
  assert.deepEqual([told(click.id), told(fill.id), told(opened.id)], [[500, 900, 4700], [4700, 4700, 8500], [300 - 60_000, 300 - 60_000, 500]]);
  assert.deepEqual(windows.map(({ target }) => target), ['T', 'T', 'T', undefined, 'T'], 'a number of a tab means another tab in another run');
});

test('b79 what was written long after a step is not read for it, and an answer that ended late is', async t => {
  const { root, store, step, visit } = record(t), hour = 3600_000, row = { k: 'x' as const, at: NOW - hour + 2000, profile: 'default', target: 'T', tab: 3, visit, from: 'page' as const, type: 'Fetch', method: 'POST', url: 'https://api.example/slow' };
  // Written an hour later: the segment has the time of this test.
  store.append(row);
  await store.flush();
  assert.deepEqual(await countSteps(root, [{ ...step, since: NOW - hour, from: NOW - hour, until: NOW - hour + 9000 }], undefined), {});
  const near = { ...step, since: Date.now() - 5000, from: Date.now() - 5000, until: Date.now() + 5000 }, id = store.append({ ...row, at: Date.now(), open: true });
  store.append({ ...row, id, at: Date.now(), status: 429, ms: 4000 });
  await store.flush();
  assert.deepEqual((await requestsOfStep(root, [near], near.id)).requests.map(({ status, unanswered, first }) => [status, unanswered, first]), [[429, undefined, true]]);
});
