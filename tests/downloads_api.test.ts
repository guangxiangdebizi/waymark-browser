import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { CUT_SHORT, notFinished } from '../src/core/arrivingFile.js';
import { accessServer } from './fixtures/accessServer.js';
import { until } from './fixtures/electronApp.js';

// #292: the downloads for a person. The list is the one of the tool `download`; what a limited token sees of it, what
// happens to a file that is not there or not handed out, and who may delete are decided on the server.
type Server = Awaited<ReturnType<typeof accessServer>>;
const PERSON = { 'x-waymark-local-settings': 'console' };
const fetched = (s: Server, name: string, profile?: string) => s.runtime.downloads.fetch({
  url: `https://files.test/${encodeURIComponent(name)}?token=secret`, profile, cookies: async () => '', fetch: (async () => new Response(`content of ${name}`)) as typeof fetch
});
const made = async (s: Server, body: Record<string, unknown>): Promise<string> => (await s.send('/api/tokens', { token: s.master(), body })).body.token;
async function serving(work: (s: Server, shown: string[]) => Promise<void>, access: 'token' | 'legacy-loopback' = 'legacy-loopback', window = true) {
  const shown: string[] = [], s = await accessServer({ access, hooks: window ? { showFile: path => { shown.push(path); } } : {} });
  try { await work(s, shown); } finally { await s.close(); }
}

test('the list is that of the tool, with the task a file came for, and is there while agents are paused', () => serving(async s => {
  const { id: task } = s.runtime.tasks!.connect('files', { kind: 'codex', label: 'Codex' }, true)!;
  const file = await runAs({ agent: 'codex', source: 'declared', transport: 'mcp-http', taskId: task } as Actor, () => fetched(s, '报表 12月.xlsx', 'work'));
  await fetched(s, 'b.csv');
  const { body } = await s.send('/api/downloads');
  assert.deepEqual(body.files, (await s.call(undefined, 'download', { action: 'list' })).value);
  assert.equal(body.folder, true);
  const mine = body.files.find((item: { id: string }) => item.id === file.id);
  assert.deepEqual([mine.taskId, mine.name, mine.url], [task, '报表 12月.xlsx', 'https://files.test/%E6%8A%A5%E8%A1%A8%2012%E6%9C%88.xlsx?token=***']);
  assert.deepEqual(body.tasks.map((item: { id: string }) => item.id), [task]);
  s.runtime.setPaused(true);
  assert.equal((await s.call(undefined, 'download', { action: 'list' })).error, true, 'an agent waits');
  assert.equal((await s.send('/api/downloads')).body.files.length, 2, 'the person does not');
}));

test('a file is only ever handed out to be saved, under its own name', () => serving(async s => {
  const file = await fetched(s, '<b>页面.html');
  const reply = await s.send(`/api/downloads/${file.id}/file`);
  assert.equal(reply.text, 'content of <b>页面.html');
  assert.deepEqual([reply.headers.get('content-type'), reply.headers.get('x-content-type-options'), reply.headers.get('cache-control')], ['application/octet-stream', 'nosniff', 'no-store']);
  assert.match(reply.headers.get('content-disposition')!, /^attachment; .*filename\*=UTF-8''_b_%E9%A1%B5%E9%9D%A2\.html$/);
  assert.equal((await s.send('/api/downloads/20260101T000000Z-00000000/file')).status, 404);
  assert.equal((await s.send('/api/downloads/..%2f..%2fsettings/file')).status, 404);
}));

test('a quarantined file stays closed, and one that was moved away is said to be gone', () => serving(async (s, shown) => {
  const { directory } = s.runtime.downloads, file = await fetched(s, 'moved.csv'), bad = await fetched(s, 'bad.csv');
  writeFileSync(join(directory, bad.id, 'download.json'), JSON.stringify({ ...bad, path: undefined, status: 'quarantined', scan: 'flagged', note: 'The scanner reported a problem' }));
  for (const [path, init] of [[`/api/downloads/${bad.id}/file`, {}], [`/api/downloads/${bad.id}/folder`, { body: {}, headers: PERSON }]] as const) {
    const reply = await s.send(path, init);
    assert.deepEqual([reply.status, reply.body.reason], [409, 'quarantined'], path);
  }
  rmSync(file.path!);
  for (const [path, init] of [[`/api/downloads/${file.id}/file`, {}], [`/api/downloads/${file.id}/folder`, { body: {}, headers: PERSON }]] as const) {
    const reply = await s.send(path, init);
    assert.deepEqual([reply.status, reply.body.reason], [404, 'gone'], path);
  }
  assert.deepEqual(shown, []);
}));

test('a file that was stopped says so in a word the page can translate; another reason stays as the browser gave it', () => serving(async s => {
  const { directory } = s.runtime.downloads, files = [await fetched(s, 'cut.csv'), await fetched(s, 'broken.csv')];
  for (const [i, note] of [CUT_SHORT, notFinished('NETWORK_FAILED')].entries()) writeFileSync(join(directory, files[i].id, 'download.json'), JSON.stringify({ ...files[i], path: undefined, status: 'not_saved', note }));
  const list = (await s.send('/api/downloads')).body.files as Array<{ name: string; stopped?: boolean; note?: string }>;
  assert.deepEqual(['cut.csv', 'broken.csv'].map(name => { const { stopped, note } = list.find(file => file.name === name)!; return [stopped, note]; }), [[true, CUT_SHORT], [undefined, 'The browser could not finish it: NETWORK_FAILED']]);
}));

test('the folder opens on this computer for a person alone, and nowhere without a window', async () => {
  await serving(async (s, shown) => {
    const file = await fetched(s, 'a.csv');
    assert.equal((await s.send(`/api/downloads/${file.id}/folder`, { body: {} })).status, 403, 'a program that does not say it is a person');
    assert.equal((await s.send(`/api/downloads/${file.id}/folder`, { body: {}, headers: PERSON })).status, 200);
    assert.deepEqual(shown, [file.path]);
  });
  await serving(async s => {
    const file = await fetched(s, 'a.csv');
    assert.equal((await s.send('/api/downloads')).body.folder, false);
    assert.equal((await s.send(`/api/downloads/${file.id}/folder`, { body: {}, headers: PERSON })).body.reason, 'no-window');
  }, 'legacy-loopback', false);
});

test('a limited token sees neither the files of other profiles nor what tasks are called, and changes nothing here', () => serving(async s => {
  const { id: task } = s.runtime.tasks!.connect('files', { kind: 'codex', label: 'Codex' }, true)!;
  const mine = await runAs({ agent: 'codex', source: 'declared', transport: 'mcp-http', taskId: task } as Actor, () => fetched(s, 'mine.csv', 'work')), bank = await fetched(s, 'bank-statement.pdf', 'default'), old = await fetched(s, 'old.csv');
  const token = await made(s, { scopes: ['read', 'act'], profiles: ['work'] }), wide = await made(s, { scopes: ['read', 'act'] });
  const { body, text } = await s.send('/api/downloads', { token });
  assert.deepEqual([body.files.map((item: { id: string }) => item.id), body.tasks], [[mine.id], []]);
  assert.doesNotMatch(text, /bank|old\.csv/);
  assert.equal((await s.send(`/api/downloads/${mine.id}/file`, { token })).status, 200);
  for (const { id } of [bank, old]) { const reply = await s.send(`/api/downloads/${id}/file`, { token }); assert.equal(reply.status, 403); assert.doesNotMatch(reply.text, /bank|old\.csv/); }
  assert.equal((await s.send('/api/downloads', { token: wide })).body.files.length, 3);
  for (const [path, body] of [[`/api/downloads/${mine.id}/remove`, {}], [`/api/downloads/${mine.id}/folder`, {}], ['/api/bulk', { kind: 'downloads', act: 'remove', items: [{ id: mine.id, name: 'mine.csv' }] }]] as const) {
    assert.equal((await s.send(path, { token: wide, body, headers: PERSON })).status, 403, path);
  }
  assert.equal((await s.send('/api/downloads')).status, 401);
}, 'token'));

test('one file or several are deleted, one that is still arriving is kept, and the page hears of every change', () => serving(async s => {
  const heard: string[] = [], stop = new AbortController(), stream = (await fetch(`${s.base}/api/events`, { signal: stop.signal })).body!.getReader();
  void (async () => { for (;;) { const { done, value } = await stream.read(); if (done) return; heard.push(...new TextDecoder().decode(value).split('\n\n').filter(part => part.startsWith('event: downloads'))); } })().catch(() => undefined);
  const [one, two, three] = [await fetched(s, 'one.csv'), await fetched(s, 'two.csv'), await fetched(s, 'three.csv')];
  await until('three changes', () => heard.length === 3);
  assert.deepEqual(new Set(heard), new Set(['event: downloads\ndata: {}']), 'the event says nothing about the files');
  assert.deepEqual((await s.send(`/api/downloads/${one.id}/remove`, { body: {}, headers: PERSON })).body, { deleted: one.id });
  assert.equal(existsSync(join(s.runtime.downloads.directory, one.id)), false);

  let finish!: (path: string) => void;
  const page = s.context.open('p9:work', 'https://shop.test/'), path = join(s.runtime.downloads.directory, '..', 'arriving');
  await until('the tab', () => [...s.runtime.tabOwnership.keys()].length > 0);
  page.emit('download', { suggestedFilename: () => 'big.zip', url: () => 'https://shop.test/big.zip', path: () => new Promise<string>(done => { finish = done; }), cancel: async () => undefined, delete: async () => undefined, page: () => page, failure: async () => null });
  const big = await until('the arriving file', async () => (await s.send('/api/downloads')).body.files.find((item: { name: string }) => item.name === 'big.zip'));
  assert.equal(big.status, 'running');
  const started = await s.send('/api/bulk', { headers: PERSON, body: { kind: 'downloads', act: 'remove', items: [one, two, big].map(({ id, name }) => ({ id, name })) } });
  assert.equal(started.status, 200, started.text);
  const job = await until('the end of it', async () => (await s.send('/api/bulk')).body.jobs.find((item: { endedAt?: string }) => item.endedAt));
  assert.deepEqual(job.items.map((item: { state: string; reason?: string }) => [item.state, item.reason]), [['kept', 'gone'], ['done', undefined], ['kept', 'arriving']]);
  assert.equal(job.canUndo, false);
  writeFileSync(path, 'zip'); finish(path);
  const saved = await until('the whole file', async () => (await s.send('/api/downloads')).body.files.find((item: { name: string; status: string }) => item.name === 'big.zip' && item.status === 'saved'));
  assert.deepEqual([saved.id, saved.profile], [big.id, 'work']);
  assert.deepEqual((await s.send('/api/downloads')).body.files.map((item: { id: string }) => item.id).sort(), [three.id, big.id].sort());
  assert.deepEqual(s.audit.all().filter(event => event.action === 'download.delete').map(event => event.detail?.id), [one.id, two.id]);
  stop.abort();
}));
