import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUILTIN_RECIPES, BUILTIN_SITE_PACKS } from '../src/core/plaza/builtinPacks.js';
import { requiredPermissions } from '../src/core/plaza/manifest.js';
import type { SitePackRef } from '../src/core/plaza/sitePack.js';
import { RecipeJournal } from '../src/ecosystem/recipes/journal.js';
import { failedExpectation } from '../src/ecosystem/recipes/lists.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { CreatorSites, TEN, type Creator } from './fixtures/recipes/creatorSites.js';
import { removeDir } from './fixtures/removeDir.js';

// #139: the creator works tracker is a built-in read recipe on the recipe runner. Its acceptance list, against two
// offline sites shaped like Bilibili's search and Douyin's creator page; no real site is contacted.

const RECIPE = BUILTIN_RECIPES.find(item => item.id === 'creators.works-tracker')!;
const builtin = (id: string): SitePackRef => { const found = BUILTIN_SITE_PACKS.find(item => item.id === id)!; return { id: found.id, version: found.version, sitePack: found.sitePack! }; };
type Row = Record<string, unknown>;

function lab(t: test.TestContext, creators: Creator[] = TEN, packs: Record<string, SitePackRef> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-tracker-'));
  t.after(() => removeDir(dir));
  const sites = new CreatorSites(creators);
  const lookup = (id: string) => packs[id] ?? (BUILTIN_SITE_PACKS.some(item => item.id === id) ? builtin(id) : undefined);
  let journal = new RecipeJournal(join(dir, 'runs')), runner = new RecipeRunner(journal, sites.driver(), lookup);
  let current = '';
  const run = (extra: { again?: boolean } = {}) => runner.run({ manifest: RECIPE, hash: 'builtin', inputs: { creators }, profile: 'anon_pool', trigger: 'console', by: 'console', onChange: record => { current = record.id; }, ...extra });
  return {
    sites, run, packs,
    rows: (id: string) => journal.rows(id) as Row[],
    stop: () => runner.stop(current),
    /** Waymark starts again: the journal is what was on disk. */
    restart: () => { journal = new RecipeJournal(join(dir, 'runs')); runner = new RecipeRunner(journal, sites.driver(), lookup); }
  };
}

test('the tracker is a built-in read recipe whose lists come from the site packs, with no code in it', () => {
  assert.ok(RECIPE, 'creators.works-tracker ships with Waymark');
  assert.equal(RECIPE.automation?.effects, 'read');
  const text = readFileSync(new URL('../src/core/plaza/recipes/creators.works-tracker.json', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /evaluate|"code"|<script|function\s*\(/i, 'a list is a typed read, never code the recipe carries');
  assert.deepEqual(requiredPermissions(RECIPE).filter(item => item !== 'read'), [], 'read only: the sites it may open come from the packs it reads');
  assert.equal((RECIPE.automation!.recipe!.inputs.properties.creators as { maxItems?: number }).maxItems, undefined, 'a list is as long as the person makes it (#220)');
});

test('ten creators on two sites give the expected rows, with missing counters left missing and never 0', async t => {
  const { run, rows, sites } = lab(t);
  const done = await run();
  assert.equal(done.status, 'succeeded', done.error?.message);
  assert.equal(sites.visits.length, 10, 'one visit per creator');
  const read = rows(done.id);
  assert.equal(read.length, 30);
  assert.equal(done.rows?.count, 30);
  for (const creator of TEN) {
    const mine = read.filter(row => String(row.item).includes(creator.creatorId));
    assert.equal(mine.length, 3, creator.creatorName);
    assert.ok(mine.every(row => row.site === creator.site && typeof row.readAt === 'string' && !Number.isNaN(Date.parse(String(row.published)))), JSON.stringify(mine[0]));
  }
  const bili = read.find(row => row.id === 'BV100-1')!;
  assert.deepEqual([bili.title, bili.views, bili.likes, bili.comments, bili.route, bili.published], ['山间小林 #1', 1000, 80, 9, 'search-by-name', '2026-12-19T00:00:00.000Z']);
  const douyin = read.filter(row => String(row.id).startsWith('MS4w0-'));
  assert.ok(douyin.every(row => row.views === null), 'Douyin shows no views: missing, not 0');
  assert.deepEqual(douyin.map(row => row.likes), [500, 501, null], 'a work whose counters the list leaves out keeps them missing');
  assert.deepEqual(done.sites!['bilibili.com'], { due: 5, read: 5, failed: 0, refused: 0, works: 15, routes: { 'search-by-name': 5 }, missed: [], newest: '2026-12-19T00:00:00.000Z' });
  assert.deepEqual([done.sites!['douyin.com'].read, done.sites!['douyin.com'].works, done.sites!['douyin.com'].routes], [5, 15, { 'creator-page': 5 }]);
  // A list where no counter is shown at all is a failed read, not a list of zeros.
  assert.equal(failedExpectation([{ published: '2026-12-19T00:00:00Z', likes: null, views: null }], { counters: ['likes', 'views'] }), 'none of likes, views is shown');
});

test('a creator page that refuses gives way to the search route, and the receipt says so', async t => {
  const pack = structuredClone(builtin('site.bilibili.com'));
  const routes = pack.sitePack.purposes!['creator.works'].routes;
  // A pack where the creator page is on for accounts too, unlike the real one's, and first; the page of the fixture site holds the rows of the search.
  const { fields: _fields, about: _about, ...own } = routes[1], page = { ...own, enabled: true, rows: { state: '__INITIAL_STATE__.upload' } };
  pack.sitePack.purposes!['creator.works'].routes = [page, routes[0]];
  const { run, rows, sites } = lab(t, TEN, { 'site.bilibili.com': pack });
  sites.refusedCreatorPages.add('101');
  const done = await run();
  assert.equal(done.status, 'succeeded', done.error?.message);
  assert.deepEqual(done.sites!['bilibili.com'].routes, { 'creator-page': 4, 'search-by-name': 1 });
  assert.equal(done.sites!['bilibili.com'].refused, 0, 'read on the second route: not a refused creator');
  assert.ok(rows(done.id).filter(row => String(row.item).includes('101')).every(row => row.route === 'search-by-name'));
  assert.ok(done.events.some(event => /阿木做饭.*creator-page refused: .*412.*read through search-by-name/.test(event.text)), JSON.stringify(done.events.map(event => event.text)));
});

test('stopping the run halfway and starting it again reads no creator twice', async t => {
  const env = lab(t);
  env.sites.beforeOpen = opened => { if (opened === 4) env.stop(); };
  const first = await env.run();
  assert.equal(first.status, 'stopped', first.error?.message);
  const before = env.sites.visits.length;
  assert.ok(before >= 4 && before < 10, `${before} visits before the stop`);
  env.sites.beforeOpen = undefined;
  env.restart();
  const second = await env.run();
  assert.equal(second.status, 'succeeded', second.error?.message);
  assert.equal(second.id, first.id, 'the same run goes on');
  assert.equal(env.sites.visits.length, 10, 'every creator read once');
  assert.equal(new Set(env.sites.visits).size, 10, JSON.stringify(env.sites.visits));
  assert.equal(env.rows(second.id).length, 30);
});

test('a renamed creator is reported by name with the route, not written as no works', async t => {
  const { run, rows, sites } = lab(t);
  sites.renamed.set('102', '夜跑的猫猫');
  const done = await run();
  assert.equal(done.status, 'succeeded', done.error?.message);
  const bili = done.sites!['bilibili.com'];
  assert.deepEqual([bili.read, bili.failed, bili.missed.length], [4, 1, 1]);
  assert.match(bili.missed[0], /^夜跑的猫 \(bilibili\.com 102\) \(search-by-name: 1 works found, none by this creator: the name may have changed\)$/);
  assert.equal(rows(done.id).filter(row => String(row.item).includes('102')).length, 0, 'nothing is written for it, not even zeros');
});

test('updating only the site pack repairs the recipe after the page changed', async t => {
  const env = lab(t);
  env.sites.redesigned = true;
  const broken = await env.run();
  assert.equal(broken.sites!['bilibili.com'].read, 0);
  assert.equal(broken.sites!['bilibili.com'].missed.length, 5);
  assert.match(broken.sites!['bilibili.com'].missed[0], /search-by-name: 0 rows, at least 1 expected/);
  assert.equal(broken.sites!['douyin.com'].read, 5, 'the other site is not touched');
  const fixed = structuredClone(builtin('site.bilibili.com'));
  fixed.version = '0.2.0';
  fixed.sitePack.purposes!['creator.works'].routes[0].rows = { state: '__pinia.search.list' };
  env.packs['site.bilibili.com'] = fixed;
  const repaired = await env.run();
  assert.notEqual(repaired.id, broken.id, 'a new run: a read recipe that finished is read again');
  assert.deepEqual([repaired.sites!['bilibili.com'].read, repaired.sites!['bilibili.com'].works], [5, 15]);
});

test('a captcha on one site ends that site\'s reads as refused; the other site goes on', async t => {
  const { run, sites } = lab(t);
  sites.captcha = true;
  const done = await run();
  assert.equal(done.status, 'succeeded', done.error?.message);
  const douyin = done.sites!['douyin.com'];
  assert.deepEqual([douyin.read, douyin.refused, douyin.works], [0, 5, 0]);
  assert.match(douyin.missed[0], /creator-page: refused: #captcha_container is present/);
  assert.equal(done.sites!['bilibili.com'].read, 5);
});
