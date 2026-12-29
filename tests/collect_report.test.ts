import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { targetOf, type Target } from '../src/core/plaza/addresses.js';
import { BUILTIN_SITE_PACKS } from '../src/core/plaza/builtinPacks.js';
import { readObject, type FieldRule } from '../src/core/plaza/values.js';
import type { Collected } from '../src/ecosystem/collect/collector.js';
import { NO_FEED, NO_WORKS } from '../src/ecosystem/collect/read.js';
import { reportOf, type Report, type ViewOptions, type Words } from '../src/ecosystem/collect/report.js';
import { CollectedStore, type Row } from '../src/ecosystem/collect/store.js';
import { diffText, partOf } from '../src/ecosystem/collect/textDiff.js';
import { VIEWS, type ViewName } from '../src/ecosystem/collect/views.js';
import { createTranslator } from '../src/i18n.js';

const DAY = 86_400_000, T0 = Date.parse('2026-12-20T00:00:00Z'), at = (days: number) => new Date(T0 + days * DAY).toISOString();
const SITES: Record<string, string> = { 'douyin.com': '抖音', 'weibo.com': '微博', 'youtube.com': 'YouTube', 'news.ycombinator.com': 'Hacker News', 'shop.example': 'shop.example' };
const target = (site: string, purpose: string, inputs: Record<string, string>, label: string): Target => targetOf({ id: `site.${site}` }, purpose, inputs, label, `https://${site}/${Object.values(inputs)[0] ?? ''}`);

/** One set-up that runs again and again: what it reads is kept, and the next run is compared with it. */
function setup(view: ViewName, options: Partial<ViewOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-collected-')), store = new CollectedStore(dir);
  /** `cut`: the run ends when it has read, and tells nobody. */
  const run = (days: number, found: Array<[Target, Row[] | { kind: Collected['kind']; why?: string; exits?: number }, Row?]>, unknown: string[] = [], language = 'zh-CN', cut = false): Report => {
    const { t, locale } = createTranslator(language), words: Words = { t, locale, zone: 'Asia/Shanghai', site: site => SITES[site] ?? site, now: T0 + days * DAY };
    const readings = found.map(([target, got, about]) => {
      const before = store.before('mine', target.key), read = Array.isArray(got);
      const collected: Collected = { target, at: at(days), rows: read ? got : [], kind: read ? 'read' : got.kind, ...(about ? { about } : {}), ...(!read && got.why ? { why: got.why } : {}), tried: Array.from({ length: read ? 1 : got.exits ?? 1 }, (_, i) => ({ kind: 'read' as const, exit: `pool:${i}` })) };
      return { ...collected, before, mine: (item: string) => store.mine('mine', target.key, item), history: (item: string) => store.history(target.key, item), texts: (most: number) => store.texts('mine', target.key, '', most) };
    });
    const report = reportOf(VIEWS[view], readings, unknown.map(line => ({ line })), words, { words: [], ...options });
    for (const { target, kind, rows, about } of readings) store.keep('mine', `run-${days}`, { target, at: at(days), rows, outcome: kind, ...(about ? { about } : {}) });
    if (!cut) store.told(`run-${days}`);
    return report;
  };
  return { run, store, done: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('#330 the answers of the sites are kept as they came, in a file of their own for each start, and go by the day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-raw-')), at = join(dir, 'raw', 'a.example'), lines = (name: string) => gunzipSync(readFileSync(join(at, name))).toString('utf8').trim().split('\n').map(line => (JSON.parse(line) as { n: number }).n);
  const first = new CollectedStore(dir);
  try {
    await Promise.all([1, 2, 3].map(n => first.keepRaw('a.example', { at: '2026-12-26T10:00:00Z', n })));
    await first.keepRaw('a.example', { at: '2026-12-27T10:00:00Z', n: 4 });
  } finally { await first.settled(); first.close(); }
  const second = new CollectedStore(dir);
  try {
    await second.keepRaw('a.example', { at: '2026-12-26T11:00:00Z', n: 5 });
    assert.deepEqual(readdirSync(at).sort(), ['2026-12-26-2.jsonl.gz', '2026-12-26.jsonl.gz', '2026-12-27.jsonl.gz']);
    assert.deepEqual([lines('2026-12-26.jsonl.gz'), lines('2026-12-26-2.jsonl.gz')], [[1, 2, 3], [5]]);
    assert.equal(await second.forgetRaw('2026-12-27'), 2, 'every file of the days before');
    assert.deepEqual(readdirSync(at), ['2026-12-27.jsonl.gz']);
  } finally { second.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('#330 accounts: first it notes, then it says who has something new and what does far better than usual', () => {
  const s = setup('works'), bai = target('douyin.com', 'creator.works', { user: 'bai' }, 'bai');
  const work = (id: number, published: number, views: number, title = `第 ${id} 条`): Row => ({ id: String(id), title, url: `https://douyin.com/video/${id}`, published: at(published), views, likes: Math.round(views / 20) });
  const old = [work(1, -20, 1000), work(2, -15, 1200), work(3, -10, 900), work(4, -8, 1100), work(5, -5, 1000)];
  try {
    const first = s.run(0, [[bai, old, { name: '白泽说', followers: 5000 }]]);
    assert.equal(first.summary, '第一次看，已记下 1 个账号的 5 条，下次开始说变化。');
    assert.equal(first.hits.length, 0);
    assert.equal(first.blocks[0].title, '涨得最快的', 'nothing stands out');
    const second = s.run(1, [[bai, [work(6, 0.5, 13_900, '假如哥斯拉出现在地球上'), ...old], { name: '白泽说', followers: 5600 }]]);
    assert.equal(second.summary, '1 个账号发了 1 条，1 条明显超过平时：白泽说《假如哥斯拉出现在地球上》 14 倍。');
    assert.deepEqual(second.hits, [{ text: '白泽说《假如哥斯拉出现在地球上》', url: 'https://douyin.com/video/6', value: '14 倍' }]);
    const [table, accounts, all] = second.blocks;
    assert.deepEqual(table.columns?.map(({ label }) => label), ['作品', '什么时候', '现在', '平时的几倍', '每小时涨']);
    assert.deepEqual([table.rows[0].when, table.rows[0].count], ['12 小时前', '1.4万 播放']);
    assert.equal(table.rows[0].perHour, Math.round(13_900 / 12));
    assert.deepEqual([accounts.rows[0].change, accounts.rows[0].new, all.rows.length], [600, 1, 6]);
    assert.deepEqual(all.columns, [['account', '账号'], ['title', '标题', 'url'], ['published', '发布时间'], ['views', '播放'], ['likes', '点赞'], ['times', '平时的几倍'], ['perHour', '每小时涨'], ['new', '新发'], ['site', '网站']].map(([key, label, link]) => ({ key, label, ...(link ? { link } : {}), ...(key === 'published' ? { time: true } : {}) })));
    const third = s.run(2, [[bai, [work(6, 0.5, 26_000, '假如哥斯拉出现在地球上'), ...old], { name: '白泽说', followers: 5600 }]]);
    assert.equal(third.summary, '1 个账号都没有新发的，也没有突然变热的。', 'what was told before is not told again');
    assert.equal(third.blocks[0].title, '涨得最快的');
    assert.equal(third.blocks[0].rows[0].perHour, Math.round((26_000 - 13_900) / 24), 'since the last reading');
  } finally { s.done(); }
});

test('#330 an account that is added later is noted first; it goes by the name most of its works have', () => {
  const s = setup('works'), bai = target('douyin.com', 'creator.works', { user: 'bai' }, 'bai'), lao = target('bilibili.com', 'creator.works', { creatorId: '546195' }, '546195');
  const work = (id: number, published: number, views: number, author = '老番茄'): Row => ({ id: String(id), title: `第 ${id} 条`, url: `https://example.com/${id}`, published: at(published), views, author });
  const usual = [1, 2, 3, 4, 5].map(id => work(id, -40 + id, 1000));
  try {
    s.run(0, [[bai, usual, { name: '白泽说' }]]);
    const second = s.run(1, [[bai, usual, { name: '白泽说' }], [lao, [work(9, -90, 90_000), work(8, 0.5, 1100, '绵羊料理'), ...usual], { name: null, followers: 5 }]]);
    assert.equal(second.summary, '1 个账号都没有新发的，也没有突然变热的。 另有 1 个是第一次看，先记下了。');
    assert.deepEqual(second.hits, []);
    assert.equal(second.blocks.find(({ title }) => title === '账号')!.rows[1].account, '老番茄');
    assert.equal(s.run(2, [[bai, usual, { name: '白泽说' }], [lao, [work(9, -90, 90_000), work(8, 0.5, 1100, '绵羊料理'), ...usual]]]).summary, '2 个账号都没有新发的，也没有突然变热的。');
  } finally { s.done(); }
});

test('#330 single posts: how old, how many, how fast', () => {
  const s = setup('works'), post = target('douyin.com', 'work', { id: '9' }, '9');
  try {
    assert.equal(s.run(1, [[post, [{ id: '9', title: '一天', url: 'https://douyin.com/video/9', published: at(0.5), likes: 1200 }]]]).summary, '《一天》发了 12 小时，1,200 赞，每小时涨 100。');
    const second = s.run(1.25, [[post, [{ id: '9', title: '一天', url: 'https://douyin.com/video/9', published: at(0.5), likes: 30_000 }]]]);
    assert.equal(second.summary, '《一天》发了 18 小时，3万 赞，每小时涨 4,800。');
    assert.deepEqual(second.hits, [{ text: '一天', value: '每小时涨 4,800，之前 100', url: 'https://douyin.com/video/9' }], 'it takes off');
    assert.deepEqual(second.blocks[0].rows.map(({ count, perHour, before }) => [count, perHour, before]), [['3万 赞', 4800, 100]]);
    assert.equal(s.run(1.5, [[post, [{ id: '9', title: '一天', url: 'https://douyin.com/video/9', published: at(0.5), likes: 40_000 }]]]).hits.length, 0, 'and goes on, more slowly');
  } finally { s.done(); }
});

test('#330 accounts and single posts in one form: each kind gets its own words and table', () => {
  const s = setup('works'), bai = target('douyin.com', 'creator.works', { user: 'bai' }, 'bai'), post = target('youtube.com', 'work', { id: '9' }, '9');
  try {
    const report = s.run(0, [[bai, [{ id: '1', title: '一', published: at(-3), likes: 10 }], { name: '白泽说' }], [post, [{ id: '9', title: '二', published: at(-1), views: 2400 }]]]);
    assert.equal(report.summary, '第一次看，已记下 1 个账号的 1 条，下次开始说变化。 《二》发了 24 小时，2,400 播放，每小时涨 100。');
    assert.deepEqual(report.blocks.filter(({ detail }) => !detail).map(({ title }) => title), ['涨得最快的', '帖子', '账号']);
    assert.deepEqual(report.blocks.filter(({ detail, only }) => detail && !only).map(({ title, rows }) => [title, rows.length]), [['全部作品', 1]]);
    assert.deepEqual(report.blocks.filter(({ whole }) => whole).map(({ only, rows }) => [only, rows.map(({ title }) => title)]), [['file', ['一', '二']]], 'a file has both kinds in one table');
  } finally { s.done(); }
});

test('#330 hot lists: one topic on two lists is one line, words come first, and what was away is dated', () => {
  const s = setup('lists', { words: ['照片', '打印'] }), dy = target('douyin.com', 'hot.list', {}, '抖音热榜'), wb = target('weibo.com', 'hot.list', {}, '微博热搜');
  const rows = (...titles: string[]) => titles.map((title, i) => ({ rank: i + 1, title, url: `https://x.example/${encodeURIComponent(title)}`, heat: 1000 - i }));
  try {
    assert.equal(s.run(0, [[dy, rows('甲', '乙')], [wb, rows('甲', '丙')]]).summary, '第一次看，已记下 2 个榜的 3 条，下次开始说变化，没有和“照片、打印”有关的。');
    const second = s.run(1, [[dy, rows('手机照片怎么打印', '甲')], [wb, rows('丁', '#手机照片，怎么打印#', '甲')]]);
    assert.equal(second.summary, '2 条新上榜，1 条和“照片、打印”有关：手机照片怎么打印（抖音第 1、微博第 2）。');
    assert.deepEqual(second.hits, [{ text: '手机照片怎么打印', value: '抖音第 1、微博第 2', url: second.hits[0].url }]);
    assert.deepEqual(second.blocks[0].rows.map(({ topic, lists, before }) => [topic, lists, before]), [['手机照片怎么打印', '抖音第 1、微博第 2', '第一次'], ['丁', '微博第 1', '第一次']]);
    const third = s.run(4, [[dy, rows('乙')], [wb, { kind: 'refused', exits: 8 }]]);
    assert.equal(third.summary, '1 条新上榜，没有和“照片、打印”有关的。 1 个没读到。');
    assert.equal(third.blocks[0].rows[0].before, '4 天前');
    assert.deepEqual(third.blocks[1].rows.map(({ what, why }) => [what, why]), [['微博热搜（微博）', '网站拦住了，换了 8 个出口都不行']]);
  } finally { s.done(); }
});

test('#365 hot lists: what comes first because of a word says which one, and a title comes before a description', () => {
  const s = setup('lists', { words: ['AI', '金价'] }), wb = target('weibo.com', 'hot.list', {}, '微博热搜'), hn = target('news.ycombinator.com', 'hot.list', {}, 'Hacker News');
  const row = (title: string, text?: string) => ({ title, ...(text ? { text } : {}), url: `https://x.example/${encodeURIComponent(title)}` }), rank = (rows: Row[]) => rows.map((item, i) => ({ rank: i + 1, ...item }));
  try {
    const first = s.run(0, [[wb, rank([row('旧闻'), row('金价和AI都在涨')])], [hn, rank([row('Horizon', 'Your own AI-powered news radar')])]]);
    assert.deepEqual(first.blocks[0].columns.map(({ key }) => key), ['topic', 'lists', 'related'], 'nothing was there before the first look');
    const { blocks: [now], hits } = s.run(1, [[wb, rank([row('旧闻'), row('金价和AI都在涨'), row('金饰还卖 1095 元', '金价跌了，AI 也这么说')])], [hn, rank([row('Horizon', 'Your own AI-powered news radar'), row('Explain it Peter')])]]);
    assert.deepEqual(now.columns.map(({ label }) => label), ['话题', '哪几个榜', '上次上榜', '有关的词']);
    assert.deepEqual(now.rows.map(({ topic, before, related }) => [topic, before, related]), [
      ['金价和AI都在涨', '一直在榜', 'AI、金价'], ['金饰还卖 1095 元', '第一次', 'AI、金价（简介里）'], ['Horizon', '一直在榜', 'AI（简介里）'], ['Explain it Peter', '第一次', '']]);
    assert.deepEqual(hits.map(({ text, value }) => [text, value]), [['金饰还卖 1095 元', '微博第 3，AI、金价（简介里）']], 'and so does the message');
  } finally { s.done(); }
});

test('#365 the list of shares: what the site says of its own texts belongs to none of them', () => {
  const { sitePack } = BUILTIN_SITE_PACKS.find(({ id }) => id === 'site.10jqka.com.cn')!, { fields } = sitePack!.purposes['hot.list'] as { fields: Record<string, FieldRule> };
  const text = (analyse?: string) => readObject({ code: '002104', name: '恒宝股份', rate: '125518', analyse }, fields).text;
  assert.equal(text('1、公司设立密码学团队。\n2、业务收入占比不足5%。 \n（免责声明：本内容由AI技术搜集公开信息总结生成，仅供参考，不构成投资建议，以上市公司公告为准）'), '1、公司设立密码学团队。 2、业务收入占比不足5%。');
  assert.equal(text('公司发布AI大模型（见公告）。'), '公司发布AI大模型（见公告）。');
  assert.equal(text(), null);
});

test('#330 hot lists: a word is a word, what has no rank is no part of the list, and a name in Latin letters stands apart', () => {
  const s = setup('lists', { words: ['AI', 'gpu'] }), hn = target('news.ycombinator.com', 'hot.list', {}, 'Hacker News'), wb = target('weibo.com', 'hot.list', {}, '微博热搜');
  try {
    const { summary, hits, blocks } = s.run(0, [[hn, [{ title: 'Explain it Peter' }, { title: 'The Grug Brained Developer' }, { title: 'Two GPUs, one laptop' }]],
      [wb, [{ title: '置顶的事', label: '热' }, { rank: 1, title: '一AI公司囤了850吨实体书' }, { title: '家的方向是某可乐', label: '官宣' }, { rank: 2, title: '买房' }]]]);
    assert.equal(summary, '第一次看，已记下 2 个榜的 5 条，下次开始说变化，2 条和“AI、gpu”有关：一AI公司囤了850吨实体书（微博第 1）。');
    assert.deepEqual(hits.map(({ text, value }) => [text, value]), [['一AI公司囤了850吨实体书', '微博第 1'], ['Two GPUs, one laptop', 'Hacker News 第 3']]);
    assert.equal(blocks.find(({ detail }) => detail)!.rows.length, 7, 'all of it stays in the table behind');
  } finally { s.done(); }
});

test('#330 hot lists: a column that is on one list three times is on one list, and what has no title is no entry', () => {
  const s = setup('lists'), sspai = target('sspai.com', 'hot.list', {}, '少数派'), qq = target('news.qq.com', 'hot.list', {}, '腾讯新闻');
  try {
    const [now, all] = s.run(0, [[sspai, [{ id: 1, title: '本周新品' }, { id: 2, title: '派评' }, { id: 3, title: '派评' }, { id: 4, title: '派评' }]], [qq, [{ id: 'note' }, { id: 5, rank: 1, title: '本周 新品' }]]]).blocks as Array<{ rows: Array<Record<string, unknown>> }>;
    assert.deepEqual(now.rows.map(row => [row.topic, row.lists]), [['本周新品', 'sspai.com 第 1、news.qq.com 第 1'], ['派评', 'sspai.com 第 2']], 'what is on two lists comes first');
    assert.equal(all.rows.length, 5, 'every entry is there, and the note of the site is not one');
  } finally { s.done(); }
});

test('#392 list receipts distinguish rows, distinct topics and the last comparison on each site', () => {
  const s = setup('lists'), a = target('weibo.com', 'hot.list', {}, 'A'), b = target('douyin.com', 'hot.list', {}, 'B');
  const c = target('empty.example', 'hot.list', {}, 'C'), rows = [{ title: 'One' }, { title: 'Two' }];
  const lists = (report: Report) => report.blocks.find(block => block.listReadings)!;
  try {
    const first = lists(s.run(0, [[a, rows], [b, [{ title: '#One#' }]]]));
    assert.deepEqual(first.topics, { total: 2, selected: 2 }, 'no comparison on a first look');
    assert.equal(first.timezone, 'Asia/Shanghai');
    const next = lists(s.run(1, [[a, rows], [b, { kind: 'refused' }], [c, { kind: 'empty' }]]));
    assert.deepEqual(next.topics, { total: 2, selected: 0, fresh: 0 });
    assert.deepEqual(next.rows.map(({ site, kind, rows, at, comparedWith }) => [site, kind, rows, at, comparedWith]), [
      ['weibo.com', 'read', 2, at(1), at(0)], ['douyin.com', 'refused', 0, at(1), undefined], ['empty.example', 'empty', 0, at(1), undefined]
    ]);
    const third = lists(s.run(2, [[a, rows], [b, rows]]));
    assert.deepEqual(third.topics, { total: 2, selected: 1, fresh: 1 });
    assert.deepEqual(third.rows.map(row => row.comparedWith), [at(1), at(0)], 'a refused visit was no baseline');
    const failed = lists(s.run(3, [[b, { kind: 'sign-in' }]]));
    assert.equal(failed.topics, undefined, 'nothing read does not mean nothing new');
    assert.equal(failed.rows[0].status, '要登录才能看');
  } finally { s.done(); }
});

test('#392 a report says which look it was compared with, and none where one page was new to it', () => {
  const s = setup('pages'), a = target('shop.example', 'page.text', { url: 'a' }, 'A'), b = target('shop.example', 'page.text', { url: 'b' }, 'B'), page = [{ title: 'Terms', text: 'One line.' }];
  try {
    assert.equal(s.run(0, [[a, page]]).comparedWith, undefined);
    assert.equal(s.run(1, [[a, page]]).comparedWith, at(0));
    assert.equal(s.run(2, [[a, page], [b, page]]).comparedWith, undefined);
    assert.equal(s.run(3, [[b, page]]).comparedWith, at(2));
    assert.equal(s.run(4, [[a, page], [b, page]]).comparedWith, at(2), 'the older of the two');
    assert.equal(s.run(5, [[a, { kind: 'refused' }]]).comparedWith, undefined, 'nothing was read');
  } finally { s.done(); }
});

test('#330 hot lists without words: new entries are the finding, but not of the first look', () => {
  const s = setup('lists'), dy = target('douyin.com', 'hot.list', {}, '抖音热榜'), rows = (...titles: string[]) => titles.map((title, i) => ({ rank: i + 1, title }));
  try {
    assert.equal(s.run(0, [[dy, rows('甲', '乙')]]).hits.length, 0);
    assert.deepEqual(s.run(1, [[dy, rows('甲', '丙', '丁')]]).hits.map(({ text }) => text), ['丙', '丁']);
  } finally { s.done(); }
});

test('#330 a word: new is what came out since, not what the search shows for the first time', () => {
  const s = setup('found', { words: ['照片打印机'] }), yt = target('youtube.com', 'search.works', { word: '照片打印机' }, '照片打印机');
  const item = (id: number, published: number, views: number): Row => ({ id: String(id), title: `打印机 ${id}`, author: '甲', url: `https://youtube.com/${id}`, published: at(published), views });
  try {
    assert.equal(s.run(0, [[yt, [item(1, -3, 500)]]]).summary, '第一次看，“照片打印机”已记下 1 条，下次开始说新发的，最近 30 天看得最多：《打印机 1》。');
    const second = s.run(1, [[yt, [item(1, -3, 700), item(2, -21, 90_000), item(3, 0.5, 12_000)]]]);
    assert.equal(second.summary, '“照片打印机”新发 1 条，看得最多：《打印机 3》。');
    assert.deepEqual(second.blocks[0].rows.map(({ title, who, count }) => [title, who, count]), [['打印机 3', '甲，12-20', '1.2万 播放']]);
    assert.equal(s.run(2, [[yt, [item(1, -3, 700), item(4, 0.9, 5)]]]).summary, '“照片打印机”新发 1 条，看得最多：《打印机 4》。', 'published before the last look, and shown only since');
    const dy = target('douyin.com', 'search.works', { word: '照片打印机' }, '照片打印机'), news = (id: number, published: number): Row => ({ id: String(id), title: `新闻 ${id}`, url: `https://news.example/${id}`, published: at(published) });
    const added = s.run(3, [[yt, [item(1, -3, 700), item(4, 0.9, 5)]], [dy, [news(8, 1.5), news(9, 2.5)]]]);
    assert.equal(added.summary, '“照片打印机”没有新发的。 另有 1 个是第一次看，先记下了。', 'a site that was added later');
  } finally { s.done(); }
});

test('#330 a keyword added today cannot suppress a finding of a keyword already watched', () => {
  const watch = (word: string) => target('youtube.com', 'search.works', { word }, word);
  const old = watch('printing'), added = watch('paper'), row = { id: 'one', title: 'Printing on paper', published: at(0.5) };
  for (const order of [[added, old], [old, added]]) {
    const s = setup('found', { words: ['printing', 'paper'] });
    try {
      s.run(0, [[old, [{ id: 'before', title: 'Before' }]]]);
      const report = s.run(1, order.map(key => [key, [row]]));
      assert.deepEqual(report.hits.map(hit => hit.text), [row.title]);
      assert.deepEqual(new Set(String(report.blocks[0].rows[0].word).split('、')), new Set(['printing', 'paper']));
      assert.equal(s.run(2, order.map(key => [key, [row]])).hits.length, 0);
    } finally { s.done(); }
  }
});

test('#373 a word: first what has it, and at a first look what came out lately; a date shows no more than is known', () => {
  const s = setup('found', { words: ['打车 抽成'] }), bili = target('bilibili.com', 'search.works', { word: '打车 抽成' }, '打车 抽成'), news = target('news.google.com', 'search.works', { word: '打车 抽成' }, '打车 抽成');
  const film = (id: string, title: string, days: number, views: number, more: Row = {}): Row => ({ id, title, author: '甲', url: `https://b.example/${id}`, published: at(days), views, text: '', ...more });
  try {
    const first = s.run(0, [[bili, [
      film('drama', '异起看《斗牌传说》', -3, 900_000, { text: '名场面' }), film('old', '网约车抽成比例过高', -115, 233_000), film('new', '上海新规：打车抽成降了', -4, 26_000),
      film('years', '抽成有多高', -1090, 70_000, { publishedTo: 'year' }), film('month', '打车贵在哪', -70, 10, { publishedTo: 'month' }), film('week', '抽成', -14, 5, { publishedTo: 'day' })
    ]], [news, [{ id: 'n', title: '多地下调平台费', author: '新浪', url: 'https://n.example/1', published: at(-1) }]]]);
    assert.equal(first.summary, '第一次看，“打车 抽成”已记下 7 条，下次开始说新发的，最近 30 天看得最多：《上海新规：打车抽成降了》。 2 条的标题和简介里没有要找的词，排在最后。');
    assert.deepEqual(first.blocks[0].columns?.map(({ label }) => label), ['标题', '谁，哪天', '播放或赞', '有关的词']);
    assert.deepEqual(first.blocks[0].rows.map(({ id, who, related }) => [id, who, related]), [
      ['new', '甲，12-16', '打车、抽成'], ['week', '甲，12-06', '抽成'], ['old', '甲，08-27', '抽成'], ['years', '甲，2023', '抽成'], ['month', '甲，2026-10', '打车'], ['drama', '甲，12-17', ''], ['n', '新浪，12-19', '']]);
    const all = first.blocks.find(({ whole }) => whole)!;
    assert.deepEqual([all.only, all.rows.length, all.rows.find(({ id }) => id === 'years')!.published, all.rows.some(row => 'publishedTo' in row)], ['file', 7, '2023', false], 'and so it is in a file');
    const next = s.run(1, [[bili, [film('clip', '牌局', 0.5, 5000, { text: '名场面' }), film('ride', '抽成又变了', 0.6, 10)]], [news, [{ id: 'm', title: '平台费新规', author: '新浪', url: 'https://n.example/2', published: at(0.5) }]]]);
    assert.deepEqual(next.hits.map(({ text }) => text), ['抽成又变了', '平台费新规'], 'a film whose description is there and has none of the words is told to nobody');
    assert.equal(next.blocks[0].rows.length, 3, 'and stands in the table');
  } finally { s.done(); }
});

test('#373 where nothing is new the table of the accounts says what each of them did last', () => {
  const s = setup('works'), nasa = target('youtube.com', 'creator.works', { handle: '@nasa' }, 'nasa'), work = (id: number, days: number, more: Row = {}): Row => ({ id: String(id), title: `第 ${id} 条`, url: `https://x.example/${id}`, published: at(days), views: 1000, ...more });
  const table = (report: Report) => report.blocks.find(({ title }) => title === '账号')!;
  try {
    const rows = [work(9, -300, { pinned: true }), work(2, -3, { views: 25_000 }), work(1, -8)];
    for (const day of [0, 1]) {
      const { detail, columns, rows: [line] } = table(s.run(day, [[nasa, rows, { name: 'NASA', followers: 5000 }]]));
      assert.deepEqual([detail, line.latest, line.latestUrl, line.when, line.count], [undefined, '第 2 条', 'https://x.example/2', `${3 + day} 天前`, '2.5万 播放']);
      assert.deepEqual(columns!.map(({ label }) => label), ['账号', '最新一条', '什么时候', '现在', '粉丝', ...(day ? ['比上次', '新发'] : [])]);
    }
    assert.equal(table(s.run(2, [[nasa, [work(3, 1.5), ...rows], { name: 'NASA' }]])).detail, true, 'with something new it lies behind');
  } finally { s.done(); }
});

test('#376 a track use count belongs to the track, not a work in the list', () => {
  const s = setup('works'), track = target('douyin.com', 'topic.works', { id: '1' }, 'Track');
  const run = (day: number, uses: number) => s.run(day, [[track, [{ id: 'x', title: 'Video' }], { name: 'Track', uses }]]);
  try {
    assert.match(run(0, 0).summary, /Track · 使用次数 0/);
    assert.equal(run(1, 7).hits[0].value, '0 → 7');
    assert.equal(run(2, 7).hits.length, 0);
  } finally { s.done(); }
});

test('#386 price events do not hide observations; crossing rearms only above the limit', () => {
  const link = target('shop.example', 'product.offer', { url: 'https://shop.example/a' }, 'A');
  const watch = (options: Partial<ViewOptions>) => {
    const s = setup('offers', options);
    let day = 0;
    return { done: s.done, look: (price: number, available = true) => s.run(day++, [[link, [{ id: 'A', price, available, currency: 'USD' }]]]) };
  };
  const cheap = watch({ when: 'cheaper' }), limit = watch({ below: 80 }), back = watch({ when: 'restock' });
  try {
    cheap.look(100);
    const up = cheap.look(110);
    assert.equal(up.hits.length, 0);
    assert.match(String(up.blocks[0].rows[0].change), /110/);
    assert.match(cheap.look(99).summary, /降价/);
    assert.match(limit.look(74.99).summary, /74.99.*已低于.*80/);
    assert.deepEqual([71, 80, 72, 90, 85, 79, 78].map(p => limit.look(p).hits.length), [0, 0, 0, 0, 0, 1, 0]);
    assert.deepEqual([true, false, false, true, true].map((stock, day) => back.look(100 - day, stock).hits.length), [0, 0, 0, 1, 0]);
  } finally { cheap.done(); limit.done(); back.done(); }
});

test('#373 a price that falls a little at each look is told when all of it is as much as was asked for', () => {
  const s = setup('offers', { percent: 5 }), link = target('shop.example', 'product.offer', { url: 'https://shop.example/a' }, 'A');
  const look = (day: number, price: number, more: Row = {}) => { const { hits, blocks } = s.run(day, [[link, [{ id: 'A', title: 'A', price, currency: 'USD', available: true, ...more }]]]); return [hits.map(({ value }) => value), blocks[0].rows[0].change]; };
  try {
    look(0, 100);
    assert.deepEqual(look(1, 98), [[], 'USD 100 → USD 98（-2%）']);
    assert.deepEqual(look(2, 96), [[], 'USD 98 → USD 96（-2%）']);
    assert.deepEqual(look(3, 95), [['USD 100 → USD 95（-5%）'], 'USD 96 → USD 95（-1%）'], 'the message says from where, the table goes by the last look');
    assert.deepEqual(look(4, 95), [[], '没变'], 'and once is enough');
    assert.deepEqual(look(5, 91), [[], 'USD 95 → USD 91（-4.2%）']);
  } finally { s.done(); }
});

test('#373 a price says how many of the sizes are there, and when the page shows another one', () => {
  const s = setup('offers'), link = (name: string) => target('shop.example', 'product.offer', { url: `https://shop.example/${name}` }, name), offer = (more: Row): Row[] => [{ id: 'x', title: 'X', price: 22, currency: 'USD', available: true, ...more }];
  try {
    const report = s.run(0, [[link('some'), offer({ inStock: 4, offered: 7 })], [link('all'), offer({ inStock: 3, offered: 3 })], [link('none'), offer({ available: false, inStock: 0, offered: 3 })], [link('bag'), offer({ price: 299.95, available: false, unseen: true })]]);
    assert.deepEqual(report.blocks[0].rows.map(({ now }) => now), ['USD 22，7 款里 4 款有货', 'USD 22，有货', 'USD 22，没货', 'USD 299.95，页面上没看到，没货']);
    assert.equal(report.summary, '第一次看，已记下 4 个商品的价格，下次开始说变化。 1 个的价格是店家给搜索引擎的，页面上没看到这个数，以页面为准。');
  } finally { s.done(); }
});

test('#373 the date of another year has its year', () => {
  const s = setup('works'), nasa = target('youtube.com', 'creator.works', { handle: '@nasa' }, 'nasa'), video = (id: number, days: number, to?: string): Row => ({ id: String(id), title: `v${id}`, url: `https://x.example/${id}`, published: at(days), views: 1000, ...(to ? { publishedTo: to } : {}) });
  try {
    const { blocks } = s.run(0, [[nasa, [video(1, -5), video(2, -59), video(3, -61), video(4, -400), video(5, -800, 'year')]]]), when = (id: string) => blocks[0].rows.find(row => row.id === id)!.when;
    assert.deepEqual(['1', '2', '3', '4', '5'].map(when), ['5 天前', '59 天前', '10-20', '2025-11-15', '2024']);
    assert.deepEqual(blocks.at(-1)!.rows.map(({ published }) => published), [at(-5), at(-59), at(-61), at(-400), '2024']);
  } finally { s.done(); }
});

test('#370 a list that was read in part is said to be one, and Shorts are held against Shorts', () => {
  const s = setup('works'), nasa = target('youtube.com', 'creator.works', { handle: '@nasa' }, 'nasa'), video = (id: string, days: number, views: number, kind?: string): Row => ({ id, title: id, url: `https://x.example/${id}`, published: at(days), views, ...(kind ? { kind } : {}) });
  const films = [1, 2, 3, 4, 5].map(i => video(`film${i}`, -10 - i, 1000)), shorts = [1, 2, 3, 4, 5].map(i => video(`short${i}`, -10 - i, 50_000, 'shorts'));
  try {
    const report = s.run(0, [[nasa, [video('short9', -2, 60_000, 'shorts'), video('film9', -2, 9000), ...films, ...shorts], { name: 'NASA' }]]);
    assert.match(report.summary, /眼下最突出：NASA《film9》，平时的 9 倍。$/);
    assert.equal(report.blocks.find(({ whole }) => whole)!.rows.find(({ id }) => id === 'short9')!.times, 1.2, 'a Short as usual');
    assert(report.blocks.find(({ whole }) => whole)!.columns!.some(({ label }) => label === '类型'));
    const { t, locale } = createTranslator('zh-CN'), reading = { target: nasa, at: at(1), kind: 'read' as const, rows: films, partly: 'HTTP 429', tried: [], before: s.store.before('mine', nasa.key), mine: () => [], history: () => [], texts: () => [] };
    const half = reportOf(VIEWS.works, [reading], [], { t, locale, site: () => 'YouTube', now: T0 + DAY }, { words: [] });
    assert.equal(half.summary, '1 个账号都没有新发的，也没有突然变热的。 1 个只读到一部分。');
    assert.deepEqual(half.blocks[1].rows.map(({ what, why }) => [what, why]), [['nasa（YouTube）', '只读到一部分，最新的可能不在里面']]);
  } finally { s.done(); }
});

test('#373 a part of a page: the first look shows what is watched, and counts that part', () => {
  const s = setup('pages', { heading: 'User-Generated Content' }), terms = target('docs.example', 'page.text', { url: 'https://docs.example/terms' }, 'terms');
  const text = (rule: string) => `A. Definitions\nD. User-Generated Content\n# Terms\n## A. Definitions\nAn account is an account.\n## D. User-Generated Content\n${rule}\n## E. Private\nNobody looks.`;
  const look = (day: number, rule: string, heading = 'x') => { void heading; return s.run(day, [[terms, [{ id: 'page' }], { title: 'Terms of Service', text: text(rule) }]]); };
  try {
    const first = look(0, 'You own what you make.');
    assert.equal(first.summary, '第一次看，已记下《Terms of Service》里“D. User-Generated Content”这一段，共 48 个字符，下次开始说改动。');
    assert.deepEqual([first.blocks[0].title, first.blocks[0].columns?.map(({ label }) => label), first.blocks[0].rows[0].part, first.blocks[0].rows[0].text], ['现在的内容', ['网页', '哪一段', '正文'], 'D. User-Generated Content', 'D. User-Generated Content\nYou own what you make.']);
    const { summary, blocks } = look(1, 'You own what you make, and we may read it.');
    assert.equal(summary, '《Terms of Service》里“D. User-Generated Content”这一段改了 1 处：“You own what you make.” → “You own what you make, and we may read…”。');
    assert.deepEqual(blocks.map(({ title }) => title), ['改动', '看了哪些网页'], 'later looks do not repeat the text');
    assert.equal(look(2, 'You own what you make, and we may read it.').summary, '《Terms of Service》里“D. User-Generated Content”这一段没有改动。', 'and nobody has to guess what was looked at');
    assert.deepEqual([blocks[1].rows[0].part, blocks[1].rows[0].characters], ['D. User-Generated Content', 'D. User-Generated Content\nYou own what you make, and we may read it.'.length]);
  } finally { s.done(); }
});

test('#371 the table that holds everything says what is new and why it is there, under the same names each time', () => {
  const s = setup('lists', { words: ['高铁'] }), wb = target('weibo.com', 'hot.list', {}, '微博热搜'), rows = (...titles: string[]) => titles.map((title, i) => ({ rank: i + 1, title, url: `https://x.example/${encodeURIComponent(title)}`, heat: 100 - i }));
  const whole = (report: Report) => { const { columns, rows: all } = report.blocks.find(table => table.whole)!; return [columns!.map(({ label }) => label), all.map(({ title, before = '', related = '' }) => [title, before, related])]; };
  try {
    assert.deepEqual(whole(s.run(0, [[wb, rows('济滨高铁通车', '甲')]])), [['榜单', '名次', '标题', '热度', '有关的词', '网站'], [['济滨高铁通车', '', '高铁'], ['甲', '', '']]]);
    assert.deepEqual(whole(s.run(1, [[wb, rows('乙', '济滨高铁通车')]])), [['榜单', '名次', '标题', '热度', '上次上榜', '有关的词', '网站'], [['乙', '第一次', ''], ['济滨高铁通车', '一直在榜', '高铁']]]);
  } finally { s.done(); }
});

test('#330 matching context and a source link may come from a different list than the title', () => {
  const a = target('weibo.com', 'hot.list', {}, 'a'), b = target('douyin.com', 'hot.list', {}, 'b');
  const s = setup('lists', { words: ['printer'] }), url = 'https://example.com/story';
  try {
    s.run(0, [[a, [{ title: 'Old' }]], [b, [{ title: 'Old' }]]]);
    const report = s.run(1, [[a, [{ title: 'New release' }]], [b, [{ title: '#New release#', text: 'A printer', url }]]]);
    assert.deepEqual(report.hits.map(h => h.url), [url]);
    assert.equal(report.blocks[0].rows[0].url, url);
    assert.equal(report.blocks.at(-1)!.rows.length, 2);
  } finally { s.done(); }
});

test('#330 per hour is a rate over actual observations, including a measured zero', () => {
  const s = setup('works'), post = target('example.com', 'work', { id: 'p' }, 'p');
  const read = (minutes: number, views: number) => s.run(minutes / 1440, [[post, [{ id: 'p', title: 'Post', views }]]]).blocks[0].rows[0];
  try {
    read(0, 0);
    assert.equal(read(1, 1).perHour, undefined);
    assert.equal(read(31, 31).perHour, 60);
    assert.equal(read(61, 91).perHour, 120);
  } finally { s.done(); }
});

test('#330 a table of price changes is independent of the threshold for sending a message', () => {
  const s = setup('offers', { percent: 5 }), link = target('shop.example', 'product.offer', { url: 'https://shop.example/a' }, 'A');
  const look = (day: number, price: number, available = true) => s.run(day, [[link, [{ id: 'A', title: 'A', price, available, currency: 'EUR' }]]]);
  try {
    look(0, 20.20);
    assert.equal(look(1, 19.19).hits.length, 1, 'a fall of exactly 5%');
    const small = look(2, 19);
    assert.equal(small.hits.length, 0);
    assert.match(small.summary, /19\.19 → EUR 19/);
    assert.equal(look(3, 19.9499).hits.length, 0, 'do not round the movement up before the comparison');
    assert.equal(look(4, 19.9499, false).hits.length, 1, 'stock alone still counts');
    assert.equal(look(5, 19.9499, false).hits.length, 0);
  } finally { s.done(); }
});

test('#330 the lowest of several prices is shown as one', () => {
  const s = setup('offers'), link = target('shop.example', 'product.offer', { url: 'https://shop.example/a' }, 'A');
  try {
    const { blocks: [prices] } = s.run(0, [[link, [{ id: 'A', title: 'A', price: 60, from: true, available: true, currency: 'EUR' }]]]);
    assert.equal(prices.rows[0].now, 'EUR 60 起，有货');
    assert.equal(s.run(1, [[link, [{ id: 'A', title: 'A', price: 55, from: true, available: true, currency: 'EUR' }]]]).summary, '1 个商品里 1 个有变化：A EUR 60 → EUR 55（-8.3%）。');
  } finally { s.done(); }
});

test('#330 an exact table-of-contents entry does not hide the section with the actual amount', () => {
  const page = (amount: number) => 'Price\nReturn\n# Shop\n## Price\nCost ' + amount + '\n## Return\nSeven days';
  assert.deepEqual(diffText(page(10), page(11), 'Price'), [{ where: 'Price', before: 'Cost 10', after: 'Cost 11' }]);
  assert.deepEqual(diffText(page(10), page(11), 'Return'), []);
});

test('#330 prices: what moved, by how much, and what is out of stock', () => {
  const s = setup('offers'), one = target('shop.example', 'product.offer', { url: 'https://shop.example/a' }, 'a'), two = target('shop.example', 'product.offer', { url: 'https://shop.example/b' }, 'b');
  const offer = (title: string, price: number, available = true): Row[] => [{ id: title, title, price, currency: 'CNY', available }];
  try {
    assert.equal(s.run(0, [[one, offer('口袋打印机', 399)], [two, offer('相纸', 59)]]).summary, '第一次看，已记下 2 个商品的价格，下次开始说变化。');
    const second = s.run(1, [[one, offer('口袋打印机', 352)], [two, offer('相纸', 59, false)]]);
    assert.equal(second.summary, '2 个商品里 2 个有变化：口袋打印机 CNY 399 → CNY 352（-11.8%）。');
    assert.deepEqual(second.blocks[0].rows.map(({ product, now, change }) => [product, now, change]), [['口袋打印机', 'CNY 352，有货', 'CNY 399 → CNY 352（-11.8%）'], ['相纸', 'CNY 59，没货', '没货了']]);
    assert.equal(s.run(2, [[one, offer('口袋打印机', 352)], [two, offer('相纸', 59, false)]]).summary, '2 个商品都没变价。');
  } finally { s.done(); }
});

test('#330 a page: what was changed into what, under which heading, without what moves by itself', () => {
  const s = setup('pages'), page = target('shop.example', 'page.text', { url: 'https://shop.example/rules' }, 'rules');
  const text = (price: string, ago: string) => `# 规则\n更新于 ${ago}\n## 价格\n会员每月 ${price} 元\n## 退款\n七天内可以退`;
  try {
    assert.equal(s.run(0, [[page, [{ id: 'page' }], { title: '服务规则', text: text('20', '3 小时前') }]]).summary, '第一次看，已记下 1 个网页，下次开始说改动。');
    assert.equal(s.run(1, [[page, [{ id: 'page' }], { title: '服务规则', text: text('20', '12 天前') }]]).summary, '《服务规则》没有改动。');
    const third = s.run(2, [[page, [{ id: 'page' }], { title: '服务规则', text: text('25', '1 天前') }]]);
    assert.equal(third.summary, '《服务规则》改了 1 处：“会员每月 20 元” → “会员每月 25 元”。');
    assert.deepEqual(third.blocks[0].rows.map(({ where, before, after }) => [where, before, after]), [['价格', '会员每月 20 元', '会员每月 25 元']]);
    assert.equal(s.run(3, [[page, { kind: 'gone' }]]).summary, '这次一个都没读到');
  } finally { s.done(); }
});

test('#330 a page with a counter: its number is told until it has moved at every one of four looks', () => {
  const s = setup('pages'), page = target('shop.example', 'page.text', { url: 'https://shop.example/rules' }, 'rules');
  const look = (day: number, people: number, version = '3.1', about = 'a') => s.run(day, [[page, [{ id: 'page' }], { title: '规则', text: `# 规则\n${people} 人来过\n版本 ${version}\n${about}` }]]);
  try {
    for (const [day, people] of [[0, 100], [1, 120], [2, 190]]) look(day, people);
    const fourth = look(3, 260);
    assert.equal(fourth.summary, '《规则》没有改动。');
    assert.equal(fourth.blocks.find(({ detail }) => detail)!.rows[0].counters, 1, 'and it is said that there is one');
    assert.equal(look(4, 300, '3.2').summary, '《规则》改了 1 处：“版本 3.1” → “版本 3.2”。');
    look(5, 300, '3.3'); look(6, 300, '3.3');
    assert.equal(look(7, 310, '3.4').summary, '《规则》改了 2 处：“300 人来过” → “310 人来过”。', 'one that stood still is news again, and so is a version');
  } finally { s.done(); }
});

test('#330 lines nobody can read, and reasons, are said in plain words; another language says the same', () => {
  const s = setup('works'), who = target('douyin.com', 'creator.works', { user: 'x' }, 'x');
  try {
    const report = s.run(0, [[who, { kind: 'sign-in' }]], ['@somebody'], 'en');
    assert.equal(report.summary, 'Nothing could be read this time');
    assert.deepEqual(report.blocks[0].rows.map(({ what, why }) => [what, why]), [['x (抖音)', 'You have to sign in to see it'], ['@somebody', 'This line could not be understood. Paste the link of a profile, topic or post']]);
    assert.deepEqual(report.counts, { asked: 2, read: 0, rows: 0 });
    const blog = target('shop.example', 'creator.works', { url: 'https://shop.example/' }, 'shop.example'), reasons = (...found: Array<{ kind: Collected['kind']; why?: string; exits?: number }>) => s.run(0, found.map(item => [blog, item])).blocks[0].rows.map(({ what, why }) => [what, why]);
    assert.deepEqual(reasons({ kind: 'unread', why: NO_FEED }, { kind: 'no-exit' }, { kind: 'unread', why: NO_WORKS }, { kind: 'unreachable', why: 'HTTP 503' }, { kind: 'shut', why: 'unreachable' }, { kind: 'late' }, { kind: 'late', why: 'disk I/O error' }), [
      ['shop.example', '还不会读这个网站，它也没有 RSS'], ['shop.example', '代理池里现在没有能用的节点'], ['shop.example', '只看到账号信息，没看到作品：可能一条都没发，也可能这次没给看'],
      ['shop.example', '网站自己出错了（HTTP 503），过会儿再试'], ['shop.example', '这个网站前面几个网页都打不开，没有再试'], ['shop.example', '时间到了还没轮到，下次先读它'], ['shop.example', '中途出错没轮到，下次先读它']
    ], 'and a page without a pack goes by its address alone');
    const id = `MS4${'w'.repeat(70)}`, long = s.run(0, [[target('douyin.com', 'creator.works', { user: id }, id), { kind: 'gone' }]]).blocks[0].rows[0];
    assert.deepEqual([[...String(long.what)].length, String(long.what).endsWith('…（抖音）'), long.url], [52, true, `https://douyin.com/${id}`]);
    const dead = { kind: 'unreachable' as const, exits: 8 };
    assert.deepEqual([reasons(dead)[0][1], s.run(0, [[who, [{ id: '1', title: 'x' }]], [blog, dead]]).blocks.find(({ title }) => title === '没读到')!.rows[0].why], ['网络不通，换了 8 个出口都打不开', '换了 8 个出口都打不开：网址可能不对，或者网站挂了'], 'where others were read it is not the network');
  } finally { s.done(); }
});

test('#330 the comparison of texts: sections, moved paragraphs, long lines', () => {
  const before = '# A\none\ntwo\n# B\nthree\nfour', after = '# A\none\n# B\nthree and a half\nfour\nfive';
  assert.deepEqual(diffText(before, after), [{ where: 'A', before: 'two', after: '' }, { where: 'B', before: 'three', after: 'three and a half' }, { where: 'B', before: '', after: 'five' }]);
  assert.deepEqual(diffText(before, after, 'b').map(({ after }) => after), ['three and a half', 'five']);
  assert.deepEqual([partOf(before, 'b'), partOf(before, 'C')], [{ heading: 'B', text: 'B\nthree\nfour' }, undefined]);
  assert.deepEqual(diffText('x\ny', 'x\ny'), []);
  const long = 'The offer is open to all members until the end of the month, at a price of ';
  assert.deepEqual(diffText(`${long}20 dollars`, `${long}25 dollars`), [{ where: '', before: '…a price of 20 dollars', after: '…a price of 25 dollars' }]);
  const moved = ['posted 3 hours ago', 'posted 2 days ago', '3 小时前更新', '12 天前 · 北京', '刚刚', 'vor 3 Stunden', 'il y a 2 jours', '3時間前', '3시간 전'];
  for (const line of moved) assert.deepEqual(diffText(`x\n${line}\ny`, `x\n${line.replace(/\d+/, '47').replace('刚刚', '5 分钟前')}\ny`), [], line);
  for (const [was, now] of [['Limit: 25,000 visits per month', 'Limit: 10,000 visits per month'], ['入住 1 天前取消不收费', '入住 7 天前取消不收费'], ['我们刚刚涨价', '我们没有涨价']]) assert.equal(diffText(`x\n${was}\ny`, `x\n${now}\ny`).length, 1, 'no clock moves that');
  const started = Date.now(), numbers = '0.1,'.repeat(10_000), many = (from: number) => Array.from({ length: 4000 }, (_, i) => `line ${from + i} of a text with some words`).join('\n');
  assert.equal(diffText(numbers, `${numbers}5`).length, 1);
  assert.equal(diffText(many(0), many(100_000)).length, 8000, 'a text that was written anew');
  assert(Date.now() - started < 3000, `${Date.now() - started} ms`);
});

test('#330 what a run read that ended before it could say so is news of the next one', () => {
  const s = setup('works'), bai = target('douyin.com', 'creator.works', { user: 'bai' }, 'bai'), work = (id: number, published: number): Row => ({ id: String(id), title: `第 ${id} 条`, url: `https://x.example/${id}`, published: at(published), likes: 100 });
  try {
    s.run(0, [[bai, [work(1, -5)]]]);
    s.run(1, [[bai, [work(2, 0.5), work(1, -5)]]], [], 'zh-CN', true);
    assert.equal(s.run(2, [[bai, [work(2, 0.5), work(1, -5)]]]).summary, '1 个账号发了 1 条，没有明显超过平时的；最新的是bai《第 2 条》。');
    assert.equal(s.run(3, [[bai, [work(2, 0.5), work(1, -5)]]]).summary, '1 个账号都没有新发的，也没有突然变热的。');
  } finally { s.done(); }
});

test('#330 a new work is one that came out after the newest of the last list: lists that are days old, that get longer, that failed once', () => {
  const s = setup('works'), bai = target('douyin.com', 'creator.works', { user: 'bai' }, 'bai'), work = (id: number, published?: number, more: Row = {}): Row => ({ id: String(id), title: `第 ${id} 条`, url: `https://x.example/${id}`, ...(published === undefined ? {} : { published: at(published) }), likes: 100, ...more });
  const fresh = (day: number, rows: Row[] | { kind: Collected['kind'] }) => s.run(day, [[bai, rows, { name: '白' }]]).hits.map(({ text }) => text);
  try {
    fresh(10, [work(2, -1), work(1, -2)]);
    assert.deepEqual(fresh(11, [work(3, 0.5), work(2, -1), work(1, -2)]), ['白《第 3 条》'], 'the site shows it ten days late');
    assert.deepEqual(fresh(12, [work(3, 0.5), work(2, -1), work(1, -2), ...[4, 5, 6].map(id => work(id, -id))]), [], 'old ones that were not loaded before');
    fresh(13, { kind: 'empty' });
    assert.deepEqual(fresh(14, [work(7, 13), work(3, 0.5), work(2, -1)]), ['白《第 7 条》'], 'and nothing that was told before the empty look');
    const plain = target('t.me', 'creator.works', { user: 'x' }, 'x'), untimed = (day: number, rows: Row[]) => s.run(day, [[plain, rows, { name: '某' }]]).hits.map(({ text }) => text);
    untimed(0, [work(9, undefined, { pinned: true }), work(2), work(1)]);
    assert.deepEqual(untimed(1, [work(8, undefined, { pinned: true }), work(3), work(2), work(1), work(0)]), ['某《第 3 条》'], 'without times the place in the list says it');
  } finally { s.done(); }
});

test('#330 a count that is not shown yet is no 0, and a rounded date is no point on a curve', () => {
  const s = setup('works'), yt = target('youtube.com', 'creator.works', { user: 'nasa' }, 'nasa'), video = (id: number, published: number, views?: number): Row => ({ id: String(id), title: `v${id}`, url: `https://x.example/${id}`, published: at(published), ...(views === undefined ? {} : { views }) });
  const old = [1, 2, 3].map(id => video(id, -10 - id, 1000));
  try {
    s.run(0, [[yt, [video(5, -0.04, 1000), ...old]]]);
    const next = s.run(1.007, [[yt, [video(6, 1), video(5, 0.007, 61_000), ...old]]]);
    assert.deepEqual(next.hits.find(({ text }) => text.includes('v6')), { text: 'nasa《v6》', url: 'https://x.example/6' });
    assert.equal(next.blocks.at(-1)!.rows.find(({ title }) => title === 'v5')!.perHour, Math.round(60_000 / 24.168), '“1 day ago” now lies after the first reading');
  } finally { s.done(); }
});

test('#330 prices are held against the last one in their own currency, and what cannot be compared is not called unmoved', () => {
  const s = setup('offers'), shop = (name: string) => target('shop.example', 'product.offer', { url: `https://shop.example/${name}` }, name), offer = (title: string, price: number | undefined, currency = 'USD', available = true): Row[] => [{ id: title, title, price, currency, available }];
  try {
    s.run(0, [[shop('a'), offer('A', 89.89)]]);
    const canada = s.run(1, [[shop('a'), offer('A', 129.39, 'CAD')], [shop('b'), offer('B', 5)]]);
    assert.equal(canada.summary, '1 个没有能和上次比的价格。 另有 1 个是第一次看，先记下了。');
    assert.deepEqual(canada.blocks[0].rows.map(({ change }) => change), ['这次是另一种货币，没法和上次比', '第一次看']);
    const back = s.run(2, [[shop('a'), offer('A', 59.89)], [shop('b'), offer('B', 5)]]);
    assert.equal(back.summary, '2 个商品里 1 个有变化：A USD 89.89 → USD 59.89（-33.4%）。');
    assert.equal(s.run(3, [[shop('a'), offer('A', 129.39, 'CAD')], [shop('b'), offer('B', 0)]]).summary, '2 个商品里 1 个有变化：B USD 5 → USD 0（-100%）。');
    assert.equal(s.run(4, [[shop('a'), offer('A', 129.39, 'CAD')], [shop('b'), offer('B', 7)]]).summary, '2 个商品里 1 个有变化：B USD 0 → USD 7。', 'from nothing there is no share');
    s.run(5, [[shop('c'), offer('C', undefined, undefined, false)]]);
    assert.equal(s.run(6, [[shop('c'), offer('C', 20)]]).summary, '1 个商品里 1 个有变化：C 又有货了。');
  } finally { s.done(); }
});
