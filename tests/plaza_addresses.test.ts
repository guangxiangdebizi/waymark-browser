import assert from 'node:assert/strict';
import test from 'node:test';
import { addressOf, linesWithOneLink, linkIn, targetOfLink, waysTo } from '../src/core/plaza/addresses.js';
import { BUILTIN_RECIPES, BUILTIN_SITE_PACKS } from '../src/core/plaza/builtinPacks.js';
import { collectStepOf } from '../src/core/plaza/recipe.js';
import type { SitePackRef } from '../src/core/plaza/sitePack.js';

const PACKS = BUILTIN_SITE_PACKS.flatMap(({ id, version, sitePack }): SitePackRef[] => sitePack ? [{ id, version, sitePack }] : []), ANY = PACKS.find(({ id }) => id === 'site.any-page')!, OWN = PACKS.filter(pack => pack !== ANY);
const purposesOf = (id: string) => collectStepOf(BUILTIN_RECIPES.find(recipe => recipe.id === id)!.automation!.recipe!)!.purposes;
const ACCOUNTS = purposesOf('watch.accounts');
/** Where a line of the form leads: the target, and the first page that is opened for it. */
const leads = (line: string, purposes = ACCOUNTS) => {
  const target = targetOfLink(line, OWN, purposes, ANY), pack = PACKS.find(({ id }) => id === target?.pack);
  return target && (target.short ? 'short' : `${target.key} -> ${addressOf(waysTo(pack!, target)[0].open, target.inputs)}`);
};

test('#330 links as people copy them lead to the account, the tag or the post', () => {
  const cases: Record<string, string | undefined> = {
    'https://space.bilibili.com/946974?spm_id_from=333.337': 'bilibili.com creator.works creatorId=946974 -> https://space.bilibili.com/946974/upload/video',
    'https://www.bilibili.com/video/BV1xx411c7mD/?share_source=copy_web': 'bilibili.com work id=BV1xx411c7mD -> https://www.bilibili.com/video/BV1xx411c7mD/',
    '【标题-哔哩哔哩】 https://b23.tv/abc123': 'short',
    '3.56 复制打开抖音，看看【示例账号的作品】假如哥斯拉… https://v.douyin.com/demo123/ 01/02 n@Q.kP': 'short',
    'https://www.douyin.com/user/MS4wLjABAAAAdemoCreator12345_exampleABCdef1234567890123?from_tab_name=main': 'douyin.com creator.works creatorId=MS4wLjABAAAAdemoCreator12345_exampleABCdef1234567890123 -> https://www.douyin.com/user/MS4wLjABAAAAdemoCreator12345_exampleABCdef1234567890123',
    'https://www.douyin.com/user/MS4wLjABAAAAdemoCreator12345?modal_id=7300000000000000001': 'douyin.com work id=7300000000000000001 -> https://www.douyin.com/video/7300000000000000001',
    'https://www.youtube.com/@NASA/videos': 'youtube.com creator.works handle=@NASA -> https://www.youtube.com/@NASA/videos?hl=en&gl=US',
    'youtube.com/channel/UCLA_DiR1FfKNvjuUpBHmylQ': 'youtube.com creator.works handle=channel/UCLA_DiR1FfKNvjuUpBHmylQ -> https://www.youtube.com/channel/UCLA_DiR1FfKNvjuUpBHmylQ/videos?hl=en&gl=US',
    'https://youtu.be/dQw4w9WgXcQ?si=x': 'youtube.com work id=dQw4w9WgXcQ -> https://www.youtube.com/watch?v=dQw4w9WgXcQ&hl=en&gl=US',
    'https://www.tiktok.com/@demo_official?lang=en': 'tiktok.com creator.works user=@demo_official -> https://www.tiktok.com/@demo_official',
    'https://www.tiktok.com/@nasa/video/7300000000000000000?q=x': 'tiktok.com work id=7300000000000000000 user=@nasa -> https://www.tiktok.com/@nasa/video/7300000000000000000',
    'https://www.tiktok.com/tag/instax': 'tiktok.com topic.works tag=instax -> https://www.tiktok.com/tag/instax',
    'https://vm.tiktok.com/ZMabcdef/': 'short',
    'https://www.instagram.com/polaroid/': 'instagram.com creator.works user=polaroid -> https://www.instagram.com/polaroid/',
    'https://www.instagram.com/polaroid/reel/C_abc-1/': 'instagram.com work id=C_abc-1 -> https://www.instagram.com/p/C_abc-1/',
    'https://www.threads.net/@polaroid': 'threads.com creator.works user=@polaroid -> https://www.threads.com/@polaroid',
    'https://www.reddit.com/r/instax/': 'reddit.com topic.works sub=instax -> https://www.reddit.com/r/instax/new/',
    'https://www.reddit.com/r/instax/comments/1abcde/title_of_it/': 'reddit.com work id=1abcde sub=instax -> https://www.reddit.com/r/instax/comments/1abcde/',
    'https://t.me/durov': 't.me creator.works channel=durov -> https://t.me/s/durov',
    'https://github.com/microsoft/playwright/issues': 'github.com work owner=microsoft repo=playwright -> https://api.github.com/repos/microsoft/playwright',
    'https://blog.example/feed/': 'blog.example creator.works url=https://blog.example/feed/ -> https://blog.example/feed/',
    'https://example.com/blog': 'example.com creator.works url=https://example.com/blog -> https://example.com/blog',
    'just words': undefined, '@somebody': undefined
  };
  for (const [line, expected] of Object.entries(cases)) assert.equal(leads(line), expected, line);
});

test('#330 products and pages: a known shop by its own pack, any other address as it is', () => {
  const prices = purposesOf('watch.prices'), pages = purposesOf('watch.pages');
  assert.equal(leads('https://www.amazon.de/-/en/Canon-Printer/dp/B0ABCDEFGH/ref=sr_1_3?th=1', prices), 'amazon.com product.offer url=https://www.amazon.de/dp/B0ABCDEFGH -> https://www.amazon.de/dp/B0ABCDEFGH');
  assert.equal(leads('https://shop.example/products/a?variant=1', prices), 'shop.example product.offer url=https://shop.example/products/a?variant=1 -> https://shop.example/products/a?variant=1');
  assert.equal(leads('看这个 https://shop.example/rules。', pages), 'shop.example page.text url=https://shop.example/rules -> https://shop.example/rules');
  assert.equal(linkIn('no link, only 3.5 of 10')?.href, undefined);
});

test('#381 several links in one line are several, as in any other list', () => {
  const nasa = 'https://www.youtube.com/@NASA', bili = 'https://space.bilibili.com/946974';
  const cases: Record<string, string[]> = {
    [`${nasa}, ${bili}`]: [nasa, bili], [`${nasa},${bili}`]: [nasa, bili], [`${nasa} ${bili}`]: [nasa, bili], [`${nasa}，${bili}；`]: [nasa, bili],
    'youtube.com/@NASA, bilibili.com/946974': ['https://youtube.com/@NASA', 'https://bilibili.com/946974'],
    [`我常看的 ${nasa} 和 ${bili}`]: [nasa, bili],
    'https://a.example/go?to=https://b.example/x,1': ['https://a.example/go?to=https://b.example/x,1'],
    'https://web.archive.org/web/2020/https://b.example/': ['https://web.archive.org/web/2020/https://b.example/'],
    '7.53 复制打开抖音，看看【某某的作品】 https://v.douyin.com/abc/ 12/25 k@x.Yz': ['https://v.douyin.com/abc/']
  };
  for (const [line, links] of Object.entries(cases)) assert.deepEqual(linesWithOneLink(line).map(part => linkIn(part)?.href), links, line);
  assert.deepEqual(linesWithOneLink('what is this'), ['what is this'], 'a line without a link is still said to be one that nobody understands');
});

test('#330 a route may be meant for some inputs only', () => {
  const news = PACKS.find(({ id }) => id === 'site.news.google.com')!, first = (word: string) => addressOf(waysTo(news, { purpose: 'search.works', inputs: { word } })[0].open, { word });
  assert.equal(first('照片打印机'), 'https://news.google.com/rss/search?q=%E7%85%A7%E7%89%87%E6%89%93%E5%8D%B0%E6%9C%BA%20when:7d&hl=zh-CN&gl=CN&ceid=CN:zh-Hans');
  assert.equal(first('photo printer'), 'https://news.google.com/rss/search?q=photo%20printer%20when:7d&hl=en-US&gl=US&ceid=US:en');
});

test('#330 every strategy reads what some pack knows, and every site and word of its form has a way', () => {
  for (const recipe of BUILTIN_RECIPES) {
    const { inputs } = recipe.automation!.recipe!, step = collectStepOf(recipe.automation!.recipe!);
    if (!step) continue;
    for (const purpose of step.purposes) assert.ok(PACKS.some(pack => pack.sitePack.purposes?.[purpose]), `${recipe.id}: ${purpose}`);
    const { sites } = inputs.properties as { sites?: { items: { enum: string[] }; default: string[] } };
    for (const site of sites?.items.enum ?? []) {
      const pack = PACKS.find(({ id }) => id === `site.${site}`), purpose = step.purposes.find(name => pack?.sitePack.purposes?.[name]);
      assert.ok(pack && purpose && waysTo(pack, { purpose, inputs: { word: 'x' } }).length, `${recipe.id}: ${site}`);
    }
    for (const site of sites?.default ?? []) assert.ok(sites!.items.enum.includes(site));
  }
});
