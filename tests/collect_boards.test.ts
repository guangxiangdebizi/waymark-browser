import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { sitePackSchema } from '../src/core/plaza/sitePack.js';
import { waysTo } from '../src/core/plaza/addresses.js';
import { builtinSitePacks } from '../src/ecosystem/packTargets.js';
import { boardForm, boardLine, DUPLICATE, UNVERIFIED, variants, verifiedBoards } from '../src/ecosystem/collect/boards.js';
import { BUILTIN_RECIPES } from '../src/core/plaza/builtinPacks.js';
import { readTarget, type CollectPage } from '../src/ecosystem/collect/read.js';
import { CollectedStore, type Source } from '../src/ecosystem/collect/store.js';
import { Collecting } from '../src/ecosystem/collect/service.js';

const route = (id: string) => ({ id, surface: 'page', open: 'https://chart.example/' + id, rows: { response: '/public', path: 'items' } });
const board = (name: string, compareCity: string) => ({ route: 'city', title: name, compareCity, proof: { selected: '.selected', label: name, path: 'scope', value: name } });
const pack = { id: 'site.chart.example', version: '1', sitePack: sitePackSchema.parse({ lastVerified: '2026-12-27', hosts: ['chart.example'],
  purposes: { 'hot.list': { routes: [route('national'), route('city')], fields: { title: 'title' } } },
  boards: { left: board('left', 'right'), right: board('right', 'left') } }) };
const targets = variants(pack, 'left');
const run = async (fallback = false, denial = false) => Promise.all(targets.map(async target => {
  const key = target.inputs.board, scope = fallback && key ? 'all' : key;
  const page: CollectPage = { screenshot: async () => undefined, look: async ask => ({
    url: ask.url, status: key && denial ? 403 : 200, held: [{ data: [{ scope, items: [{ title: key ?? 'all' }] }] }, { answers: [{ selection: key }] }]
  }) };
  return { target, ...await readTarget(page, pack, target, 1000), at: new Date().toISOString(), tried: [] };
}));

test('#344 no unavailable board in a form; a proved pair appears automatically', () => {
  const recipe = BUILTIN_RECIPES.find(r => r.id === 'watch.hot-lists')!;
  const off = ['douyin.com', 'toutiao.com'].map(name => builtinSitePacks('site.' + name)!);
  assert.equal(boardForm(recipe, () => off).automation!.recipe!.inputs.properties.boards, undefined);
  const form = boardForm(recipe, () => [...off, pack]).automation!.recipe!.inputs;
  assert.deepEqual(form.properties.boards, { type: 'array', title: 'Extra boards', items: { type: 'string', enum: ['chart.example:left', 'chart.example:right'] }, default: [] });
  assert.equal(recipe.automation!.recipe!.inputs.properties.boards, undefined);
});

test('#344 two proved cities and national; no promotion of fallback, missing or repeated controls', async () => {
  assert.deepEqual(targets.map(t => waysTo(pack, t).map(route => route.id)), [['city'], ['city'], ['national']]);
  const results = await run();
  assert.deepEqual(verifiedBoards(pack, results).map(r => r.kind), ['read', 'read', 'read']);
  assert.equal(verifiedBoards(pack, results.slice(0, 2))[0].why, UNVERIFIED);
  assert.equal(verifiedBoards(pack, await run(true))[0].why, UNVERIFIED);
  assert.equal(verifiedBoards(pack, await run(false, true))[0].kind, 'refused');
  results[0].rows = results[2].rows;
  assert.equal(verifiedBoards(pack, results)[0].why, DUPLICATE);
  for (const name of ['douyin.com', 'toutiao.com']) {
    const current = builtinSitePacks('site.' + name)!;
    assert.deepEqual(waysTo(current, variants(current, 'beijing')[0]), []);
  }
});

test('#344 the service reports an off board without navigating it and links the national reading', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'boards-')), national = builtinSitePacks('site.douyin.com')!;
  const urls: string[] = [], runtime = { getConfig: () => ({ uiLanguage: 'en', collecting: { atOnce: 1, tries: 1 } }) };
  const data = { word_list: Array.from({ length: 10 }, (_, i) => ({ word: 'topic ' + i, hot_value: 10 + i })) };
  const page: CollectPage = { screenshot: async () => undefined, look: async ask => {
    urls.push(ask.url);
    return { url: ask.url, held: [{ data: [data] }], raw: { answers: [{ text: JSON.stringify(data) }] } };
  } };
  const service = new Collecting(runtime as never, {} as never, dir, { packs: () => [national], ledger: () => undefined }, {
    take: async () => ({ name: 'test', exit: () => undefined, settle: async () => true, page: async () => page, renew: async () => {}, leave: async () => {} })
  });
  t.after(async () => { await service.close(); await rm(dir, { recursive: true, force: true }); });
  const report = await service.collect({ step: { purposes: ['hot.list'], view: 'lists' }, sites: ['douyin.com'], boards: ['douyin.com:beijing'], links: [], words: [],
    setups: ['test'], run: 'run', manual: true, signal: new AbortController().signal, deadline: Date.now() + 60000 });
  assert.equal(urls.length, 1);
  assert.deepEqual(report.counts, { asked: 2, read: 1, rows: 10 });
  const rows = report.blocks.find(b => b.rows.some(row => row.file))!.rows;
  assert.match(String(rows[0].file), /\.gz#L1/);
  assert.equal(rows[1].status, 'Board scope unverified');
  assert.equal(service.search({ kind: 'lists' }).length, 10);
});

test('#344 replay gzip by Beijing day including unchanged data, unknown fields and refusals', async t => {
  const root = await mkdtemp(join(tmpdir(), 'charts-')), store = new CollectedStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const data = JSON.parse(await readFile(new URL('./fixtures/board-answer.json', import.meta.url), 'utf8'));
  const sources: Source[] = [], at = '2026-12-26T19:00:00Z';
  const save = async (kind: string) => store.keepRaw('chart.example', boardLine(targets[0], { at, kind }, { answers: [{ path: '/public', text: JSON.stringify(data) }] }), s => sources.push(s));
  await save('read'); await save('read');
  data.word_list[0].future = { extra: [7] };
  await save('read'); await save('refused');
  assert.match(sources[0].file, /2026-12-27/);
  assert.deepEqual(sources.map(s => s.line), [1, 2, 3, 4]);
  const lines = gunzipSync(await readFile(join(root, sources[0].file))).toString().trim().split('\n').map(s => JSON.parse(s));
  assert.deepEqual(lines[0], lines[1]);
  assert.deepEqual(JSON.parse(lines[2].data.answers[0].text), data);
  assert.equal(lines[3].error, 'refused');
  assert.ok(!lines[3].data);
});
