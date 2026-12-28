// #330: the strategies with a real browser against made-up sites: each place a pack may name, a page that asks about
// cookies first, a site found by its feed, a product that is gone, and a second look that says what changed.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { existingRecipes } from '../src/ecosystem/recipes/service.js';
import { strategySites } from './fixtures/strategySites.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

const { clips, web, folder, state, close } = await strategySites();
const h = await waymarkHarness({ '/': 'home' }, config => { config.uiLanguage = 'zh-CN'; config.ecosystem = { ...config.ecosystem, plazaFolders: [folder] }; });
const started = Date.now();
try {
  await h.api('/api/recipes');
  assert.equal((await h.api('/api/settings', { uiTimezone: 'Invalid/Zone' })).status, 400);
  assert.equal((await h.api('/api/settings', { uiTimezone: 'Asia/Shanghai' })).body.uiTimezone, 'Asia/Shanghai');
  assert.equal((await h.api('/api/settings')).body.uiTimezone, 'Asia/Shanghai');
  const recipes = existingRecipes(h.runtime)!;
  recipes.pause = () => 0;
  const { status, body } = await h.api('/api/plaza/packages/site.clips.localhost/install', { grant: [`origin:${clips}`, 'origin:https://clips.localhost'] });
  assert.equal(status, 200, JSON.stringify(body));
  const run = async (id: string, inputs: Record<string, unknown>) => {
    const first = await h.api(`/api/recipes/${id}/run`, { inputs });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    for (let i = 0; i < 1200; i++) {
      const { body: now } = await h.api(`/api/recipes/runs/${first.body.run}`);
      if (now.status !== 'running') return now;
      await new Promise(done => setTimeout(done, 100));
    }
    throw new Error(`${id} did not end`);
  };
  const raws = (site: string): Array<Record<string, unknown>> => {
    const at = join(dirname(recipes.root), 'collected', 'raw', site);
    return readdirSync(at).flatMap(name => gunzipSync(readFileSync(join(at, name))).toString('utf8').trim().split('\n').map(line => JSON.parse(line)));
  };
  type Table = { title: string; rows: Array<Record<string, any>>; detail?: boolean };
  const table = (receipt: { report: { blocks: Table[] } }, title: string) => receipt.report.blocks.find(block => block.title === title)?.rows ?? [];

  // The test pack is local, not one of the public sites enumerated by the signed built-in forms.
  const stories = (later: boolean, search: boolean) => {
    const view = search ? 'found' : 'lists';
    return recipes.collecting.collect({
      step: { view, purposes: [search ? 'search.works' : 'hot.list'] },
      setups: [view], run: `stories-${view}-${later}`, links: [], sites: ['clips.localhost'],
      words: later && search ? ['paper', 'printer'] : ['printer'], manual: true,
      signal: new AbortController().signal, deadline: Date.now() + 90_000
    });
  };
  for (const search of [false, true]) {
    const baseline = await stories(false, search);
    assert.deepEqual([baseline.counts.rows, baseline.hits.length], [6, 0], baseline.summary);
  }
  const shirt = { links: `${web}/p/shirt?color=blue`, percent: 5, tell: false };
  assert.equal(table(await run('watch.prices', shirt), '价格')[0].now, 'EUR 20.2，有货', 'the shop says that this colour is in stock (#386)');
  assert.equal(table(await run('watch.prices', { links: `${web}/p/paper`, tell: false }), '价格')[0].now, 'EUR 9，页面上没看到', 'a price for search engines that the page shows to nobody (#373)');

  const accounts = { links: [`${clips}/u/ana`, `${clips}/state/cleo`, `${clips}/seen/dora`, `${web}/blog/`, `${clips}/u/ben`, `${web}/no-feed`, 'what is this'].join('\n') };
  const one = await run('watch.accounts', accounts);
  assert.equal(one.status, 'succeeded', JSON.stringify(one.error));
  assert.equal(one.report.summary, '第一次看，已记下 4 个账号的 22 条，下次开始说变化。 3 个没读到。');
  assert.deepEqual(table(one, '账号').map(({ account, followers }) => [account, followers]), [['Ana', 12_000], ['Cleo', undefined], ['Dora', 3400], ['A blog', undefined]]);
  assert.deepEqual(table(one, '没读到').map(({ what, why }) => [what, why]), [['ben（片段）', '网站拦住了'], [`web.localhost/no-feed`, '还不会读这个网站，它也没有 RSS'], ['what is this', '看不懂这一行，请贴主页、话题或帖子的链接']]);
  const all = table(one, '全部作品');
  assert.deepEqual(all.filter(({ account }) => account === 'A blog').map(({ title, author }) => [title, author]), [['Post 1 & more', 'Eve'], ['Post 2 & more', 'Eve'], ['Post 3 & more', 'Eve']]);
  assert.equal(all.find(({ id }) => id === 'dora2')!.url, `${clips}/v/dora2`);
  assert.deepEqual(all.filter(({ account }) => account === 'Cleo').slice(0, 3).map(({ title, views, kind, text }) => [title, views, kind, text]), [['A short one', 40, 'shorts', 'Words about it.'], ['Clip 0 of cleo', 1234, undefined, 'Words about it.'], ['Clip 1 of cleo', 1010, undefined, undefined]], 'her page has six clips; the feed has one more and says exactly how many saw it (#370)');
  assert.equal(state.cookieQuestions, 1, 'asked once, and answered with the choice that allows less');

  const old = await run('watch.accounts', { links: `${clips}/state/kleo` });
  assert.deepEqual(table(old, '账号').map(({ account }) => account), ['Cleo'], 'a script that leads on to another address is followed');
  const products = { links: `${web}/p/printer\n${web}/p/camera-old` };
  const before = await run('watch.prices', products);
  assert.deepEqual(table(before, '价格').map(({ product, now }) => [product, now]), [['Printer', 'EUR 129，有货']]);
  assert.deepEqual(table(before, '没读到').map(({ why }) => why), ['页面没有了，或者链接不对'], 'what the shop shows in its place is not the camera');
  assert.equal((await run('watch.pages', { links: `${web}/terms` })).report.summary, '第一次看，已记下 1 个网页，下次开始说改动。');

  const texts = await run('watch.pages', { links: `${web}/slowly\n${web}/denied` });
  assert.deepEqual(table(texts, '没读到').map(({ why }) => why), ['网站拦住了'], 'what a refusal says is not the text of the page');
  const said = raws('web.localhost').filter(({ url }) => String(url).endsWith('/slowly') || String(url).endsWith('/denied'));
  assert.deepEqual(said.map(({ kind, status }) => [kind, status]).sort(), [['read', 200], ['refused', 403]], 'and both answers are kept as they came');
  assert.match(String(said.find(({ kind }) => kind === 'read')!.html), /second half/);

  Object.assign(state, { later: true, price: 99 });
  for (const search of [false, true]) {
    const next = await stories(true, search);
    assert.deepEqual(next.hits.map(hit => hit.text), ['Printer released'], next.summary);
  }
  const cheaper = await run('watch.prices', shirt);
  assert.deepEqual(cheaper.report.hits, [{ text: 'Shirt', url: shirt.links, value: 'EUR 20.2 → EUR 19.19（-5%）' }]);
  assert.equal(table(cheaper, '价格')[0].change, 'EUR 20.2 → EUR 19.19（-5%）');
  const [two, after, page] = [await run('watch.accounts', accounts), await run('watch.prices', products), await run('watch.pages', { links: `${web}/terms` })];
  assert.equal(two.report.summary, '1 个账号发了 1 条，1 条明显超过平时：Ana《A new one》 88 倍。 3 个没读到。');
  assert.equal(after.report.summary, '1 个商品里 1 个有变化：Printer EUR 129 → EUR 99（-23.3%）。 1 个没读到。');
  assert.match(page.report.summary, /^《Terms》改了 2 处：“.*20 euros.*” → “.*25 euros.*”。$/, 'the second is the count of people who saw it');
  assert.deepEqual(table(page, '改动').map(({ where }) => where), ['Price', 'Return']);
  const part = { links: `${web}/terms`, heading: 'price' };
  assert.deepEqual((await run('watch.pages', part)).report.summary, '《Terms》里“Price”这一段没有改动。');

  // Once the sites have said what they are called, a set-up goes by that and not by the ids in its links.
  assert.deepEqual(await Promise.all([two, after, page].map(async ({ run: id }) => (await h.api(`/api/recipes/runs/${id}`)).body.about)), [['Ana', 'Cleo', 'Dora', 'A blog', 'ben', 'web.localhost/no-feed'], ['Printer', 'web.localhost/p/camera-…'], ['Terms']]);

  const nothing = await run('watch.accounts', { links: `${clips}/u/ben` });
  assert.deepEqual([nothing.status, nothing.error.reason, nothing.report.summary], ['failed', 'NOTHING_READ', '这次一个都没读到']);
  const { body: kept } = await h.api('/api/recipes/collected?site=clips.localhost&text=new&limit=5');
  // One notification for the story, but the hot list and each query retain their own observation.
  const saved = kept.rows.map(({ of, title, views }: Record<string, unknown>) => [of, title, views]);
  assert.deepEqual(saved.sort(), [['Ana', 'A new one', 90_000], ...['printer', 'paper', '片段'].map(label => [label, 'Printer released', 2500])].sort());
  // As a file it is everything, with the names and the times of people (#371).
  const csv = async (path: string) => (await (await fetch(`${h.waymark}${path}`)).text()).replace('\uFEFF', '').trim().split('\r\n');
  const [header, ...lines] = await csv(`/api/recipes/runs/${two.run}?format=csv`);
  assert.deepEqual([lines.length, header.split(',').slice(0, 5)], [23, ['账号', '标题', '作者', '发布时间 (Asia/Shanghai)', '播放']], header);
  assert.match(lines.find(line => line.includes('A new one'))!, /^Ana,A new one,,\d{4}-\d\d-\d\d \d\d:\d\d,90000,/);
  assert.equal((await csv('/api/recipes/collected?format=csv&kind=lists&text=released')).length, 2, 'of the hot lists only');
  const [names, ...read] = await csv('/api/recipes/collected?format=csv&text=new&text=Short%20one&site=clips.localhost');
  assert.ok(names.startsWith('读取时间 (Asia/Shanghai),在哪里读到的,名次,标题,发布时间 (Asia/Shanghai),'), names);
  assert.deepEqual([read.length, read.filter(line => line.includes('A short one')).length], [7, 3], 'one of the two words is enough');
  const agent = await h.agent('somebody'), told = await agent.call('schedules', { action: 'run_result', run: two.run });
  assert.deepEqual([told.data.summary, told.data.blocks.length <= 4], [two.report.summary, true], told.text.slice(0, 300));
  const profiles = Object.keys(h.config.profiles ?? {}).filter(name => name.startsWith('collect-'));
  assert.ok(profiles.length >= 1 && profiles.length <= 3, profiles.join());
  console.log(`The strategies read ${profiles.length} visitors' worth of made-up sites in ${Math.round((Date.now() - started) / 1000)} s`);
} finally { await Promise.race([h.close(), new Promise(done => setTimeout(done, 8000))]); close(); }
process.exit(0);
