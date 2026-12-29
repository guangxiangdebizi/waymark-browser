import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { unitsOf } from '../src/browser/backup/archiveSpec.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { runtimeBuildInfo } from '../src/core/buildInfo.js';
import { takeInventory } from '../src/core/state/inventory.js';
import type { StatePlaces } from '../src/core/state/registry.js';
import { breakerFor } from '../src/ecosystem/CircuitBreaker.js';
import { PluginRuntime } from '../src/ecosystem/PluginRuntime.js';
import type { RunModule } from '../src/schedules/module.js';
import { planSchema, type Plan } from '../src/schedules/plan.js';
import { CARD, KEPT, previewOf, RESULT_LIMIT, excerptOf } from '../src/schedules/results.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #211: a run says what it found and what it made, on the card. Issue #220: a result is never lost for its size.
// How it looks, and that nothing from a site runs in the console, is in tests/schedule_results_e2e.ts.

const base = { enabled: true, time: '00:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7] };
const plan = (more: Partial<Plan>) => planSchema.parse({ ...base, name: 'job', module: 'job', ...more });
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function setup(t: TestContext, file = 's.sqlite') {
  const dir = mkdtempSync(join(tmpdir(), 'wm-211-')), store = new ScheduleStore(file === ':memory:' ? file : join(dir, file));
  let work: (folder: () => string) => unknown = () => undefined;
  const module: RunModule = async (_plan, _visits, _signal, _deadline, folder) => ({ value: await work(folder), moduleHash: 'h' });
  const scheduler = new Scheduler(store, async ({ url }) => ({ title: ' Prices \n today ', text: `Lamp\n\n   12.50   EUR\n${'long '.repeat(200)}`, url }), undefined, () => true, Date.now, 60_000, { gapMs: 0, jitter: 0 }, module);
  t.after(async () => { await scheduler.stop(); removeDir(dir); });
  const service = scheduleService(scheduler, { scripts: async () => [], profiles: () => [], modules: { ...NO_MODULES, check: async () => undefined }, now: Date.now });
  /** Runs a module that does this, and gives its schedule and record. */
  const run = async (next: typeof work, id = store.save(plan({}), Date.now())) => {
    work = next;
    const started = scheduler.run(id)!;
    while (scheduler.running()) await new Promise(done => setTimeout(done, 5));
    return { id, run: started, record: store.runOf(id, started, { whole: false }) };
  };
  return { dir, store, scheduler, service, run };
}

test('#220: five megabytes of rows succeed; the record has the beginning, and the run and its export all of it', async t => {
  const { dir, store, service, run } = setup(t), text = 'x'.repeat(230);
  const { id, run: one, record } = await run(() => ({ rows: Array.from({ length: 20_000 }, (_, n) => ({ n, text })), more: true }));
  assert.deepEqual([record.status, record.rows, record.message, record.more], ['succeeded', 20_000, '20000 rows', true]);
  assert.ok(record.resultBytes > 5_000_000);
  assert.ok(size(record) < KEPT.bytes + 2000 && record.result.rows.length >= 10, `${size(record)} bytes with ${record.result.rows.length} rows`);
  assert.deepEqual(record.result.rows[0], { n: 0, text });
  const whole = service.runOf(id, one);
  assert.deepEqual([whole.result.rows.length, whole.result.rows[19_999], 'resultBytes' in whole], [20_000, { n: 19_999, text }, false]);
  assert.equal(service.exported(id, 'csv', one).file.rows, 20_000);
  assert.equal(service.exported(id, 'json').file.rows, 20_000);
  const { items } = await service.list({ preview: true });
  assert.ok(size(items) < CARD.bytes + 2000, `the list has ${size(items)} bytes`);
  const began = performance.now();
  for (let i = 0; i < 20; i++) store.list({ preview: true });
  assert.ok(performance.now() - began < 1000, 'the list does not read the files');

  // An export of many runs has the newest whatever its size.
  assert.deepEqual(store.exportRuns(id, 1000).runs.length, 1);
  // Somebody tidied up the folder: what the record has is still shown, and it is said that the rest is gone.
  const files = join(dir, 's-files', id, one);
  rmSync(files, { recursive: true });
  const left = service.runOf(id, one);
  assert.deepEqual([left.resultMissing, left.result.rows[0].n], [true, 0]);
  service.remove(id);
  assert.equal(existsSync(join(dir, 's-files', id)), true, 'in the trash it keeps them (#238)');
  service.purge(id);
  await store.files.settled();
  assert.equal(existsSync(join(dir, 's-files', id)), false, 'files go with their schedule');
});

test('#220: a result that fits stays in the record, and one with no place for a file stays there whole', async t => {
  const { dir, run } = setup(t);
  const small = await run(() => ['x'.repeat(RESULT_LIMIT - 100)]);
  assert.deepEqual([small.record.result[0].length, small.record.resultBytes], [RESULT_LIMIT - 100, undefined]);
  assert.equal(existsSync(join(dir, 's-files')), false, 'no folder is made for nothing');
  const memory = setup(t, ':memory:'), warned = t.mock.method(console, 'warn', () => undefined);
  const { record } = await memory.run(() => ['x'.repeat(RESULT_LIMIT)]);
  assert.deepEqual([record.status, record.result[0].length], ['succeeded', RESULT_LIMIT]);
  assert.match(String(warned.mock.calls[0].arguments[0]), /stays in its record/);
});

test('#211: summary, blocks and files are kept as the module gave them; a missing file is said so in its place', async t => {
  const { dir, store, service, run } = setup(t), elsewhere = join(dir, 'reports');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, '日报.html'), '<h1>x</h1>');
  const { id, run: one, record } = await run(folder => {
    writeFileSync(join(folder(), 'table.xlsx'), 'abc');
    writeFileSync(join(folder(), 'notes.txt'), 'n');
    mkdirSync(join(folder(), '日报.html'));
    return { summary: ' 3 of 17 are cheaper. ', blocks: [{ type: 'metrics', items: [{ label: 'cheaper', value: 3 }] }, { type: 'table', title: 'Prices', rows: [{ a: 1 }, { a: 2 }] }, { type: 'table', title: 'Shops', rows: [{ b: 1 }] },
      { type: 'file', path: 'table.xlsx' }, { type: 'file', path: join(elsewhere, '日报.html') }, { type: 'image', path: 'gone.png' }, { type: 'new kind', x: 1 }] };
  });
  assert.deepEqual([record.status, record.summary, record.message, record.rows], ['succeeded', '3 of 17 are cheaper.', '3 of 17 are cheaper.', 3]);
  assert.deepEqual(record.files, [{ name: 'notes.txt', bytes: 1 }, { name: 'table.xlsx', bytes: 3 }, { name: '日报 (2).html', bytes: 10 }]);
  const { blocks } = record.result;
  assert.deepEqual([blocks[3].file, blocks[4].file, blocks[5].missing, blocks[6]], ['table.xlsx', '日报 (2).html', 'ENOENT', { type: 'new kind', x: 1 }]);
  writeFileSync(join(elsewhere, '日报.html'), 'changed afterwards');
  assert.equal(store.files.list(id, one)[2].bytes, 10, 'the record keeps the file as it was then');

  const [item] = (await service.list({ preview: true })).items as Array<{ last: Record<string, any> }>;
  assert.deepEqual([item.last.summary, item.last.status, item.last.files.length, item.last.result.blocks[1].total], ['3 of 17 are cheaper.', 'succeeded', 3, 2]);
  const [lean] = (await service.list()).items as Array<{ last: Record<string, unknown> }>;
  assert.deepEqual(['result' in lean.last, 'files' in lean.last, lean.last.summary], [false, false, '3 of 17 are cheaper.'], 'agents and scripts get a short list');

  const exported = JSON.parse(service.exported(id, 'json', one).file.bytes.toString());
  const source = { 'waymark.epoch': 1, 'waymark.waymark': runtimeBuildInfo().version, 'waymark.module': { id: 'job' } };
  assert.deepEqual(exported.rows, [{ a: 1, ...source }, { a: 2, ...source }]);
  assert.deepEqual(exported.more[0], { name: 'Shops', rows: [{ b: 1, ...source }] });

  // While it runs again, and after a failure, the card still has what the last good run found; what a failed run wrote is kept.
  const failed = await run(folder => { writeFileSync(join(folder(), 'half.csv'), 'a'); throw new Error('The shop is closed.'); }, id);
  assert.deepEqual([failed.record.status, failed.record.files], ['failed', [{ name: 'half.csv', bytes: 1 }]]);
  const { last } = (await service.list({ preview: true })).items[0] as { last: Record<string, any> };
  assert.deepEqual([last.status, last.message, last.before.status, last.before.summary], ['failed', 'The shop is closed.', 'succeeded', '3 of 17 are cheaper.']);
});

test('#211: other uses of the names summary and blocks, and rows alone, mean what they meant', async t => {
  const { run } = setup(t);
  const rows = await run(() => ({ rows: [{ a: 1 }], currency: 'EUR' }));
  assert.deepEqual([rows.record.result, rows.record.rows, rows.record.message, rows.record.summary, rows.record.files], [{ rows: [{ a: 1 }], currency: 'EUR' }, 1, '1 rows', undefined, undefined]);
  for (const value of [{ summary: { total: 3 }, blocks: 7 }, { blocks: ['a', 'b'] }, { blocks: [] }]) {
    const { record } = await run(() => value);
    assert.deepEqual([record.result, record.rows, record.summary, record.message], [value, undefined, undefined, 'The module finished.']);
  }
});

test('#211: a preview fits its place, cuts nothing in half and says how much there was', () => {
  const url = `https://a.example/${'p'.repeat(700)}`;
  const wide = Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`c${n}`, '字'.repeat(3000)]));
  for (const result of [{ rows: Array.from({ length: 500 }, () => wide) }, { blocks: Array.from({ length: 300 }, () => ({ type: 'table', rows: [wide, wide, wide, wide] })) }, '😀'.repeat(1e6), { a: { b: { c: { d: { e: { f: wide } } } } } }]) for (const place of [CARD, KEPT]) {
    const small = previewOf(result, place);
    assert.ok(size(small) <= place.bytes, `${size(small)} bytes`);
    assert.doesNotMatch(JSON.stringify(small), /\\ud[89ab]/i, 'no half characters');
  }
  const card = previewOf({ summary: 's', blocks: [{ type: 'table', rows: Array.from({ length: 17 }, () => ({ url })) }, { type: 'markdown', text: 'm'.repeat(5000) }] }, CARD) as { blocks: Array<Record<string, any>> };
  assert.deepEqual([card.blocks[0].rows.length, card.blocks[0].total, card.blocks[0].rows[0].url, card.blocks[1].cut], [3, 17, url, true]);
});

test('#211: a page plan keeps the title and the beginning of the text, and nothing more of the page', async t => {
  const { store, scheduler, service } = setup(t), id = store.save(planSchema.parse({ ...base, name: 'page', url: 'https://a.example/x' }), Date.now());
  scheduler.run(id);
  while (scheduler.running()) await new Promise(done => setTimeout(done, 5));
  const { last } = (await service.list({ preview: true })).items[0] as { last: Record<string, any> };
  assert.deepEqual([last.excerpt.title, last.excerpt.text.slice(0, 15)], ['Prices today', 'Lamp\n12.50 EUR\n']);
  assert.ok(last.excerpt.text.length <= 281);
  // #233: the menus of a page are not what it says. Nothing but menus leaves the title alone.
  const menus = ['Skip to content', 'Products', 'Sign in'];
  assert.deepEqual(excerptOf({ title: ' Trending  today ', text: 'Skip to content\nProducts\n Sign  in \nTrending today\nfirst / repo\nProducts for all', furniture: menus }), { title: 'Trending today', text: 'first / repo\nProducts for all' });
  assert.equal(excerptOf({ title: 'x', text: menus.join('\n'), furniture: menus }).text, '');
});

test('#211: files are given to whoever may see the run, by name, and never with the rights of the console', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-211-http-')), s = await accessServer({ access: 'token' });
  t.after(async () => { await s.close(); removeDir(dir); });
  writeFileSync(join(dir, 'report.mjs'), `import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
    export async function run(ctx) { for (const name of ['a b.html', '表.xlsx', 'x.svg', 'p.pdf']) writeFileSync(join(ctx.folder, name), '<script>1</script>'); return { summary: 'done', rows: Array.from({ length: 3000 }, () => ({ t: 'y'.repeat(200) })) }; }`);
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ id: 'report', version: '1.0.0', module: './report.mjs' }));
  s.config.ecosystem = { pluginsDir: dir, trustedModules: [] };
  const eco = new PluginRuntime(s.runtime, new ChallengeBroker(s.runtime, s.config, createLocalCapabilities(s.config)), breakerFor(s.audit));
  s.config.ecosystem.trustedModules = [(await eco.load('report')).module!.sha256];
  const token = s.master(), { id } = (await s.send('/api/schedules', { token, body: { ...base, name: 'r', module: 'report' } })).body;
  const { run } = (await s.send(`/api/schedules/${id}/run`, { token, body: {} })).body, at = `/api/schedules/${id}/runs/${run}`;
  let record: any;
  while ((record = (await s.send(at, { token })).body).status === 'running') await new Promise(done => setTimeout(done, 20));
  assert.deepEqual([record.status, record.files.length, record.result.rows.length], ['succeeded', 4, 3000], record.message);

  const get = (name: string, more = {}) => s.send(`${at}/files/${name}`, { token, ...more });
  const html = await get('a%20b.html');
  assert.deepEqual([html.status, html.headers.get('content-type'), html.headers.get('x-content-type-options'), html.text], [200, 'text/html; charset=utf-8', 'nosniff', '<script>1</script>']);
  assert.match(html.headers.get('content-security-policy')!, /^sandbox (?!.*allow-(?:scripts|same-origin)).*default-src 'none'/);
  assert.match((await get('x.svg')).headers.get('content-security-policy')!, /^sandbox/);
  assert.match((await get('a%20b.html?download=1')).headers.get('content-disposition')!, /^attachment/);
  const book = await get('%E8%A1%A8.xlsx');
  assert.deepEqual([book.headers.get('content-type'), book.headers.get('content-disposition')!.startsWith("attachment; filename=\"_.xlsx\"; filename*=UTF-8''%E8%A1%A8.xlsx")], ['application/octet-stream', true]);
  for (const name of ['none.html', '..%2Fresult.json', '..%5Cresult.json', '%2e%2e%2fresult.json']) assert.ok((await get(name)).status >= 400, name);
  assert.equal((await s.send(`/api/schedules/${id}/runs/${id}/files/x.svg`, { token })).status, 409, 'a run of another schedule');
  const narrow = (await s.send('/api/tokens', { token, body: { scopes: ['read', 'act'], profiles: ['work'] } })).body.token;
  assert.equal((await get('x.svg', { token: narrow })).status, 403);

  // An agent gets the beginning of a large result and the way to the rest.
  const { value } = await s.call(token, 'schedules', { action: 'run_result', id, run });
  assert.ok(JSON.stringify(value).length < KEPT.bytes + 4000);
  assert.match(JSON.stringify(value), /format: \\"json\\" saves all of it as a file/);
  const saved = await s.call(token, 'schedules', { action: 'run_result', id, run, format: 'json' });
  assert.equal(saved.error, false, JSON.stringify(saved.value));

  // Upgrades, backups and the inventory know the folder.
  const tasks = s.config.taskDirectory!, places = { data: join(dir, 'none'), records: join(dir, 'none'), tasks, audit: join(dir, 'none'), skills: join(dir, 'none'), downloads: join(dir, 'none'), settingsFile: join(dir, 'none.json'), profiles: {} } as StatePlaces;
  assert.ok(readdirSync(tasks).some(name => /^schedules-.*-files$/.test(name)));
  const inventory = takeInventory(places);
  assert.deepEqual(inventory.items.find(item => item.id === 'schedule-files')?.counts, { runsWithFiles: 1 });
  assert.equal(inventory.unknown.some(path => /-files$/.test(path)), false);
  assert.ok(unitsOf(places, { portable: true }).some(unit => unit.area === 'tasks' && unit.path.endsWith(`-files/${id}`)));
});
