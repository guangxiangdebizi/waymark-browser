import assert from 'node:assert/strict';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AuditEvent } from '../src/audit/AuditEvent.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { entryWith, eventsOf, forEachLine, forEachLineAsync } from '../src/audit/ledgerRead.js';
import { searchHistory } from '../src/browser/history.js';
import { loadConfig } from '../src/config.js';
import { computeInsights, METRICS, registerMetric, serializeReport } from '../src/insights/Insights.js';
import { buildProvenance, sessionDetail } from '../src/insights/Provenance.js';
import { report } from '../src/insights/reports.js';
import { startServer } from '../src/server.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import { removeDir } from './fixtures/removeDir.js';

// A ledger grows for months, and nearly all of it is about something else than what is asked for. These tests count what
// one answer takes, not seconds: how many entries are taken apart for it on the thread that answers everybody.

const DAY = 86_400_000, NOW = Date.now();
/** A folder that is removed once what works in it is closed. */
function temp(t: TestContext, close?: () => Promise<unknown>): string { const dir = mkdtempSync(join(tmpdir(), 'wm-ledger-work-')); t.after(async () => { await close?.(); await removeDir(dir); }); return dir; }

/** How many texts are parsed while `work` is under way. */
async function parsing<T>(t: TestContext, work: () => T | Promise<T>): Promise<{ value: T; parsed: number }> {
  const real = JSON.parse;
  let parsed = 0;
  const counted = t.mock.method(JSON, 'parse', (...args: Parameters<typeof JSON.parse>) => { parsed++; return real(...args); });
  try { return { value: await work(), parsed }; } finally { counted.mock.restore(); }
}

/** One entry of one of twenty tasks; every tenth is a visit. */
function entry(n: number, at: number): string {
  const task = `task${String(n % 20).padStart(4, '0')}`, visit = n % 200 < 20, page = { url: `https://shop.test/p/${n}`, title: `第 ${n} 页 — Ünïcode 🛒` };
  return JSON.stringify({
    id: `e-${n}`, sequence: n + 1, timestamp: new Date(at).toISOString(), session: task, run: 'run1', pageId: 1 + n % 20, status: visit ? 'info' : n % 7 ? 'success' : 'failure', action: visit ? 'history.visit' : ['click', 'navigate', 'read'][n % 3], after: page,
    actor: { agent: n % 2 ? 'codex' : 'claude-code', source: 'mcp-client', transport: 'mcp-session', session: `s-${task}`, call: `c${n}`, taskId: task }, durationMs: 100 + n % 900
  } satisfies AuditEvent);
}

/** Entries of the last three days up to half an hour ago, in two closed files and the one that is written. */
function ledger(dir: string, count = 6000): string[] {
  const lines = Array.from({ length: count }, (_, n) => entry(n, NOW - 3 * DAY + n * ((3 * DAY - 1_800_000) / count))), part = Math.ceil(count / 3);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `events.seg-${NOW - 2 * DAY}-001.jsonl`), lines.slice(0, part).join('\n') + '\n');
  writeFileSync(join(dir, `events.seg-${NOW - DAY}-002.jsonl`), lines.slice(part, 2 * part).join('\n') + '\n');
  writeFileSync(join(dir, 'events.jsonl'), lines.slice(2 * part).join('\n') + '\n');
  return lines;
}

test('lines come out whole wherever a chunk ends, and a word picks those that have it', async t => {
  const dir = temp(t), file = join(dir, 'events.jsonl'), long = `{"long":"${'长 line '.repeat(60_000)}","taskId":"mine"}`;
  // Two chunks and more of text whose characters take one to four bytes, with both kinds of line end, empty lines and a torn end.
  const text = Array.from({ length: 9000 }, (_, n) => n === 4000 ? long : n % 97 ? `{"n":${n},"taskId":"${n % 31 ? 'other' : 'mine'}","t":"${'é汉🛒x'.repeat(n % 13)}"}` : '').map((line, n) => line + (n % 5 ? '\n' : '\r\n')).join('') + '{"taskId":"mine","torn';
  writeFileSync(file, text);
  const lines = text.split(/\r?\n/).filter(Boolean), word = entryWith('taskId', 'mine');
  for (const [having, expected] of [[undefined, lines], [word, lines.filter(line => line.includes(word))], ['"nobody"', []]] as const) {
    const later: string[] = [], now: string[] = [], opened: string[] = [], shared: string[] = [];
    await forEachLineAsync(file, line => later.push(line), having);
    forEachLine(file, line => now.push(line), having);
    await forEachLineAsync(openSync(file, 'r'), line => opened.push(line), having);
    const fd = openSync(file, 'r');
    try { for (let i = 0; i < 2; i++) { shared.length = 0; forEachLine(fd, line => shared.push(line), having); } } finally { closeSync(fd); }
    for (const [how, found] of Object.entries({ later, now, opened, shared })) assert.deepEqual(found, expected, `${how}, ${having}`);
  }
  assert.ok(lines.length > 8000 && text.length > 600_000);
  forEachLine(join(dir, 'missing.jsonl'), () => assert.fail());
});

test('to find the visits of one task, the entries of the others are not taken apart', async t => {
  const dir = temp(t), lines = ledger(dir), audit = new AuditLog(dir);
  const mine = lines.map(line => JSON.parse(line) as AuditEvent).filter(event => event.action === 'history.visit' && event.actor?.taskId === 'task0003');
  const { value: found, parsed } = await parsing(t, () => searchHistory(audit, { limit: 5 }, 'task0003'));
  assert.deepEqual([found.total, found.visits.map(({ url }) => url)], [mine.length, mine.slice(-5).reverse().map(event => event.after!.url)]);
  assert.ok(mine.length > 20 && parsed <= lines.length / 20 + 1, `${parsed} of ${lines.length} entries were parsed for ${mine.length} visits`);
  const everybody = await parsing(t, () => searchHistory(audit, { scope: 'all', query: 'ünïcode' }));
  assert.equal(everybody.value.total, 600);
  assert.ok(everybody.parsed <= 601, `${everybody.parsed}`);
  // Nothing of a task is older than the task. A clock that was put back by less than a day loses nothing.
  const late = await parsing(t, () => searchHistory(audit, {}, 'task0003', false, new Date(NOW - DAY / 2).toISOString()));
  assert.equal(late.value.total, mine.filter(event => event.timestamp >= new Date(NOW - 1.5 * DAY).toISOString()).length);
  assert.ok(late.parsed < parsed);
});

test('what is followed is read once: after that only what was recorded since, and it is always what a new reading gives', async t => {
  const dir = temp(t, () => audit.flush());
  ledger(dir);
  const audit = new AuditLog(dir, { flushIntervalMs: 20 });
  const id = 'task0004', since = new Date(NOW - 2.5 * DAY).toISOString(), ofTask = (event: AuditEvent) => event.actor?.taskId === id && event.action !== 'history.visit', words = entryWith('taskId', id);
  const follow = () => audit.follow(id, since, ofTask, words), again = () => audit.read(since, ofTask);
  const actor = (taskId: string) => ({ agent: 'codex', source: 'mcp-client' as const, transport: 'mcp-session' as const, taskId });
  const record = (taskId: string, action = 'click') => audit.record({ action, status: 'success', actor: actor(taskId), session: taskId });
  const written = (events: AuditEvent[]) => events.map(event => JSON.parse(JSON.stringify(event)) as AuditEvent), same = async (what: string) => assert.deepEqual(written(await follow()), written(await again()), what);

  // Two at once share one reading, and what is recorded while it goes on is in it.
  const [first, second, meanwhile] = await Promise.all([follow(), follow(), new Promise(done => setTimeout(done, 1)).then(() => record(id))]);
  assert.ok(first.length > 200 && Math.abs(second.length - first.length) <= 1);
  assert.equal((await follow()).at(-1)?.id, meanwhile.id);
  await same('after the first look');

  const step = record(id), others = Array.from({ length: 30 }, (_, n) => record(`task00${10 + n % 9}`));
  const { value: next, parsed } = await parsing(t, follow);
  assert.equal(parsed, 0, 'nothing is read from the files again');
  assert.equal(next.at(-1)?.id, step.id);
  assert.equal(next.some(event => others.some(other => other.id === event.id)), false);
  // The picture of a step arrives after the step.
  audit.attachScreenshot(step, 'late.jpg');
  assert.equal((await follow()).find(event => event.id === step.id)?.screenshot, 'late.jpg');
  await same('with a picture that came later');
  next.length = 0;
  await same('what one asker does with the list is not seen by the next');

  // More than memory holds: read anew, and nothing is missing.
  const many = Array.from({ length: 1500 }, (_, n) => record(n % 3 ? 'task0005' : id));
  const after = await parsing(t, follow);
  assert.ok(after.parsed > 0);
  assert.deepEqual(after.value.slice(-500).map(event => event.id), many.filter((_, n) => n % 3 === 0).map(event => event.id));
  await same('after more than memory holds');

  // Four are followed at a time; the one asked for longest ago goes.
  for (const other of ['task0006', 'task0007', 'task0008', 'task0009']) await audit.follow(other, since, event => event.actor?.taskId === other, entryWith('taskId', other));
  assert.ok((await parsing(t, follow)).parsed > 0);
  assert.equal((await parsing(t, follow)).parsed, 0);

  // What was removed from the ledger is gone here too.
  assert.ok((await audit.prune(1)).removed > 1000);
  const left = await follow();
  assert.ok(left.length > 500 && left.every(event => event.timestamp >= new Date(NOW - DAY).toISOString()));
  await same('after old entries were removed');

  // A reading that failed is not kept.
  const broken = join(dir, `events.seg-${NOW}-004.jsonl`);
  mkdirSync(broken);
  await assert.rejects(audit.follow('other', since, ofTask, words));
  rmdirSync(broken);
  assert.equal((await audit.follow('other', since, ofTask, words)).length, left.length);
});

/** Waymark with nothing but a ledger and tasks. */
async function served(dir: string) {
  const config = { ...loadConfig('server', { quiet: true }) }, audit = new AuditLog(join(dir, 'audit'));
  config.server = { ...config.server, port: await freeLoopbackPort() };
  config.taskDirectory = join(dir, 'tasks');
  const runtime = {
    audit, tabOwnership: new Map(), clearTaskTakeovers: () => undefined, taskTabs: async () => ({ mine: [], otherAgents: [], user: [], degraded: false }), tidyTask: async () => [], capabilities: { list: () => [] },
    isPaused: () => false, setPaused: () => undefined, busyCount: () => 0, pageCount: () => 0, isDegraded: () => false, getClipboardProviderId: () => '', getAmbientMouseState: () => ({ enabled: false, moving: false }), slots: () => ({}), tabs: async () => []
  };
  const server = await startServer(config, runtime as never, { list: () => [], command: async () => ({}) } as never);
  // As text: what the test itself parses is not counted.
  const ask = (path: string) => new Promise<string>((done, failed) => { get(`http://127.0.0.1:${config.server.port}${path}`, { agent: false }, res => { let text = ''; res.setEncoding('utf8').on('data', part => { text += part; }).on('end', () => done(text)); }).on('error', failed); });
  return { audit, ask, close: () => server.close() };
}

test('a page that shows a task gets the newest steps, and asking for the names of many tasks opens no ledger', async t => {
  const dir = temp(t, () => waymark.close()), tasks = join(dir, 'tasks'), names = ['0a0a0001', '0a0a0002', '0a0a0003'];
  ledger(join(dir, 'audit'), 9000);
  mkdirSync(tasks);
  for (const [n, id] of names.entries()) writeFileSync(join(tasks, `${id}.json`), JSON.stringify({ named: true, task: { id, name: `Old work ${n}`, client: { kind: 'codex', label: 'Codex' }, groupId: `g${n}`, profile: 'default', status: 'done', startedAt: new Date(NOW - (3 - n) * DAY).toISOString(), endedAt: new Date(NOW - 1_800_000).toISOString(), lastActivityAt: new Date(NOW - 1_800_000).toISOString(), sites: [], stats: { actions: 9, failed: 0, tokensEst: 1, secondsSaved: 1 }, thumbnails: ['a.jpg'] } }));
  const waymark = await served(dir), { audit, ask } = waymark, at = `/api/tasks/${names[0]}`;
  for (let n = 0; n < 400; n++) audit.record({ action: 'click', status: 'success', actor: { agent: 'codex', source: 'mcp-client', transport: 'mcp-session', taskId: names[0], call: `x${n}` }, after: { url: 'https://shop.test/', title: `Step ${n}` } });

  const whole = JSON.parse(await ask(at)), { value: text, parsed } = await parsing(t, () => ask(`${at}?timeline=0&steps=150`)), shown = JSON.parse(text);
  assert.equal(parsed, 0, 'looking again reads nothing again');
  assert.deepEqual([whole.timeline.length, whole.steps.length, whole.stepsTotal], [400, 400, undefined], 'as before for whoever asks as before');
  assert.deepEqual([shown.timeline, shown.steps, shown.stepsTotal], [undefined, whole.steps.slice(0, 150), 400]);
  assert.deepEqual([shown.task, shown.tabs], [whole.task, whole.tabs]);
  assert.ok(text.length < 60_000, `${text.length} characters`);

  const listed = await parsing(t, () => ask(`/api/tasks?limit=500&ids=${names[0]},${names[2]},ffffffff`));
  assert.equal(listed.parsed, 0);
  assert.deepEqual(JSON.parse(listed.value).tasks.map((task: { name: string }) => task.name).sort(), ['Old work 0', 'Old work 2']);

  // The console shows no estimate of what was saved, so a month of the ledger is not gone through for it.
  const brief = await parsing(t, () => ask('/api/summary?savings=0'));
  assert.ok(brief.parsed < 100, `${brief.parsed}`);
  const { now: _now, ...said } = JSON.parse(brief.value), { now: _then, savedTokens, ...usual } = JSON.parse(await ask('/api/summary'));
  assert.equal(typeof savedTokens, 'number');
  assert.deepEqual(said, usual);

  // Statistics of weeks are not worked out where everybody is answered.
  for (const path of ['insights?days=7', 'agents?days=7', 'sessions/s%3As-task0007']) {
    const { value, parsed } = await parsing(t, () => ask(`/api/${path}`));
    assert.ok(value.length > 5000 && parsed < 10, `${path}: ${parsed}`);
  }
});

test('statistics of a long ledger are worked out beside the server, and are the same', async t => {
  const dir = temp(t, () => audit.flush());
  ledger(dir, 9000);
  const audit = new AuditLog(dir, { flushIntervalMs: 60_000 }), since = new Date(NOW - 7 * DAY).toISOString(), now = NOW + 60_000;
  const options = { days: 7, now, timezone: 'Asia/Shanghai', assumptions: { charsPerToken: 3 } };
  // Entries that are not on disk yet count as well.
  for (let n = 0; n < 20; n++) audit.record({ action: 'mcp.call', status: 'info', actor: { agent: 'cursor', source: 'mcp-client', transport: 'mcp-session', session: 's-new', call: `n${n}` }, detail: { tool: 'act', ok: n % 2 === 0, requestChars: 10, responseChars: 90 } });
  assert.ok(audit.bytesSince(since) > 2 * 1024 * 1024);
  const events = await audit.read(since), { value, parsed } = await parsing(t, () => report(audit, 'insights', since, options));
  assert.equal(parsed, 0);
  assert.deepEqual(JSON.parse(value!), JSON.parse(JSON.stringify(serializeReport(computeInsights(events, options)))));
  assert.equal(JSON.parse(value!).tools.find((item: { tool: string }) => item.tool === 'act').calls, 20);
  assert.ok(JSON.parse(value!).metrics.find((item: { id: string }) => item.id === 'actions').value > 5000);

  // Two are worked out one after the other, and a file that is closed meanwhile is not lost.
  const [tree, session, nobody] = await Promise.all([report(audit, 'agents', since, { days: 7, now, q: 'shop.test/p/11' }), report(audit, 'session', '', 's:s-task0007', { idle: true }), report(audit, 'session', since, 's:nobody'),
    audit.flush().then(() => renameSync(join(dir, 'events.jsonl'), join(dir, `events.seg-${NOW}-003.jsonl`)))]);
  assert.deepEqual(JSON.parse(tree!).agents, JSON.parse(JSON.stringify(buildProvenance(events, { days: 7, now, q: 'shop.test/p/11' }).agents)));
  assert.deepEqual(JSON.parse(session!), JSON.parse(JSON.stringify(sessionDetail(events, 's:s-task0007', { idle: true }))));
  assert.equal(nobody, undefined);

  // A metric that was added while Waymark runs is not known in another thread: then it is worked out here.
  const own = { id: 'ownClicks', group: 'activity', unit: 'count', compute: ctx => ctx.events.filter(event => event.action === 'click').length } satisfies Parameters<typeof registerMetric>[0];
  registerMetric(own);
  try { assert.ok(JSON.parse((await report(audit, 'stats', since, options))!).metrics.find((item: { id: string }) => item.id === 'ownClicks').value > 1000); } finally { METRICS.splice(METRICS.indexOf(own), 1); }
});

test('a thread reads the ledger as it was when it was asked, whatever happens to the file that is written', t => {
  const dir = temp(t), lines = ledger(dir, 90), files = [1, 2].map(n => join(dir, `events.seg-${NOW - (3 - n) * DAY}-00${n}.jsonl`)), active = openSync(join(dir, 'events.jsonl'), 'r');
  try {
    renameSync(join(dir, 'events.jsonl'), join(dir, 'events.seg-9-009.jsonl'));
    writeFileSync(join(dir, 'events.jsonl'), entry(500, NOW) + '\n');
    const pending = [lines[89], entry(90, NOW), '{"torn'], found = eventsOf({ since: '', files: [...files, join(dir, 'gone.jsonl')], active, pending });
    assert.deepEqual(found.map(event => event.id), Array.from({ length: 91 }, (_, n) => `e-${n}`));
    assert.equal(readFileSync(active, 'utf8').length > 0, true, 'and leaves the file open for whoever opened it');
  } finally { closeSync(active); }
});
