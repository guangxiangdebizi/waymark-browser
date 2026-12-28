import assert from 'node:assert/strict';
import test from 'node:test';
import { targetOf } from '../src/core/plaza/addresses.js';
import { builtinSitePacks } from '../src/ecosystem/packTargets.js';
import { createTranslator } from '../src/i18n.js';
import { aboutTitle, appendPosts, searchTitle, topicPlan } from '../src/ecosystem/collect/topicPosts.js';
import type { Reading, Report } from '../src/ecosystem/collect/report.js';

// Public search excerpts from 2026-12-27: similar wording can identify a different line or launch.
const rail = '北京地铁22号线发车', launch = '我国成功发射吉利星座07组卫星';
test('#345 topic titles are words, not markup; matching the wrong number or constellation is insufficient', () => {
  assert.equal(searchTitle('【#北京地铁２２号线发车#】'), rail);
  assert.ok(aboutTitle(rail)('京冀首条跨省域地铁北京地铁22号线正式通车运营'));
  assert.ok(!aboutTitle(rail)('北京地铁4号线发车音乐（大兴线不弄了)'));
  assert.ok(!aboutTitle(rail)('廣州地鐵22號線(往芳村)行車片段 Guangzhou Metro Line 22(to Fangcun)'));
  assert.ok(aboutTitle(launch)('太原卫星发射中心在山东海阳附近海域成功发射吉利星座07组卫星'));
  assert.ok(!aboutTitle(launch)('我国成功发射吉利星座01组卫星'));
  assert.ok(!aboutTitle(launch)('我国成功发射微厘空间低轨卫星系统07组01星02星 卫星进入预定轨道 发射任务取得圆满成功'));
  assert.ok(!aboutTitle('rain in London')('Only rain'));
});

test('#345 a word selects unique topics, not a list of posts; gaps and time remain visible', () => {
  const packs = ['news.google.com', 'bilibili.com', 'youtube.com', 'news.ycombinator.com'].map(site => builtinSitePacks('site.' + site)!);
  const reading = { rows: [{ title: rail, link: 'https://source.example/first' }, { title: launch }, { title: '#' + rail + '#' }] } as Reading;
  const plan = topicPlan([reading], ['地铁', '卫星'], packs, 1);
  assert.equal(plan.total, 2);
  assert.equal(plan.targets.length, 4);
  assert.equal(topicPlan([reading], [], packs, 5).targets.length, 0);
  assert.equal(plan.targets[0].inputs.word, rail);
  const report = { blocks: [], summary: '' } as unknown as Report;
  const result = { target: plan.targets[0], kind: 'read', before: {}, rows: [{ title: rail, url: 'https://post.example/one', author: 'A', views: 8, comments: 2 }] } as Reading;
  appendPosts(report, plan, new Map([[result.target, result]]), { ...createTranslator('en'), now: Date.now(), site: name => name });
  assert.match(report.summary, /2 matching topics, 1 selected; time ran out on 1/);
  assert.equal(report.blocks[0].rows[0].original, 'https://source.example/first');
  assert.equal(report.blocks[0].rows[0].comments, 2);
  assert.equal((report.blocks[0] as { apart?: true }).apart, true, 'a file of one table has the lists, not these');
  const said = (which: typeof plan) => { const done = { blocks: [], summary: 'Read.' } as unknown as Report; appendPosts(done, which, new Map(which.targets.map(target => [target, { ...result, target }])), { ...createTranslator('en'), now: Date.now(), site: name => name }); return done.summary; };
  assert.equal(said(plan), 'Read. 2 matching topics, 1 looked up.', 'time that did not run out is not mentioned');
  assert.equal(said(topicPlan([reading], ['nothing like it'], packs, 1)), 'Read.');
});
