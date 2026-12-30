import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import amazon from './packs/amazon.com.json' with { type: 'json' };
import kr from './packs/36kr.com.json' with { type: 'json' };
import samr from './packs/samr.gov.cn.json' with { type: 'json' };
import cls from './packs/cls.cn.json' with { type: 'json' };
import anyPage from './packs/any-page.json' with { type: 'json' };
import baidu from './packs/baidu.com.json' with { type: 'json' };
import bilibili from './packs/bilibili.com.json' with { type: 'json' };
import claude from './packs/claude.ai.json' with { type: 'json' };
import douyin from './packs/douyin.com.json' with { type: 'json' };
import github from './packs/github.com.json' with { type: 'json' };
import google from './packs/google.com.json' with { type: 'json' };
import googleNews from './packs/news.google.com.json' with { type: 'json' };
import googleTrends from './packs/trends.google.com.json' with { type: 'json' };
import hackerNews from './packs/news.ycombinator.com.json' with { type: 'json' };
import hupu from './packs/hupu.com.json' with { type: 'json' };
import instagram from './packs/instagram.com.json' with { type: 'json' };
import juejin from './packs/juejin.cn.json' with { type: 'json' };
import kuaishou from './packs/kuaishou.com.json' with { type: 'json' };
import netease from './packs/163.com.json' with { type: 'json' };
import reddit from './packs/reddit.com.json' with { type: 'json' };
import sina from './packs/sina.cn.json' with { type: 'json' };
import sspai from './packs/sspai.com.json' with { type: 'json' };
import taobao from './packs/taobao.com.json' with { type: 'json' };
import telegram from './packs/t.me.json' with { type: 'json' };
import tencentNews from './packs/news.qq.com.json' with { type: 'json' };
import thepaper from './packs/thepaper.cn.json' with { type: 'json' };
import threads from './packs/threads.com.json' with { type: 'json' };
import tieba from './packs/tieba.baidu.com.json' with { type: 'json' };
import tiktok from './packs/tiktok.com.json' with { type: 'json' };
import tonghuashun from './packs/10jqka.com.cn.json' with { type: 'json' };
import toutiao from './packs/toutiao.com.json' with { type: 'json' };
import v2ex from './packs/v2ex.com.json' with { type: 'json' };
import wallstreetcn from './packs/wallstreetcn.com.json' with { type: 'json' };
import weibo from './packs/weibo.com.json' with { type: 'json' };
import x from './packs/x.com.json' with { type: 'json' };
import xiaohongshu from './packs/xiaohongshu.com.json' with { type: 'json' };
import youtube from './packs/youtube.com.json' with { type: 'json' };
import zhihu from './packs/zhihu.com.json' with { type: 'json' };
import { fromRoot } from '../paths.js';
import { parseManifest, type PackageManifest } from './manifest.js';
import creatorsTracker from './recipes/creators.works-tracker.json' with { type: 'json' };
import watchAccounts from './recipes/watch.accounts.json' with { type: 'json' };
import watchHotLists from './recipes/watch.hot-lists.json' with { type: 'json' };
import watchPages from './recipes/watch.pages.json' with { type: 'json' };
import watchPrices from './recipes/watch.prices.json' with { type: 'json' };
import watchWords from './recipes/watch.words.json' with { type: 'json' };

/**
 * Site packs that ship with Waymark (#129), as data files in ./packs. They are plaza packages like any other: a newer
 * version installed from the plaza replaces one, and rolling it back brings this one back. The order is the order
 * auth_status lists their sign-in probes in.
 */
export const BUILTIN_SITE_PACKS: PackageManifest[] = [github, google, x, youtube, reddit, weibo, claude, bilibili, xiaohongshu, douyin, zhihu, taobao,
  baidu, toutiao, tiktok, instagram, threads, telegram, hackerNews, googleNews, amazon,
  kuaishou, tieba, tencentNews, netease, sina, thepaper, hupu, wallstreetcn, tonghuashun, sspai, juejin, v2ex, googleTrends, kr, samr, cls, anyPage]
  .map(raw => parseManifest(raw, `built-in site pack ${(raw as { id?: string }).id}`));
/** Whoever builds an installer for their own people can put packs of their own beside it (docs/windows-installer.md): one JSON file each, read once at the start. */
function takeInPacksBeside(folder: string): void {
  if (existsSync(folder)) for (const file of readdirSync(folder).filter(name => name.endsWith('.json')).sort()) {
    try {
      const pack = parseManifest(JSON.parse(readFileSync(join(folder, file), 'utf8')), `site pack ${file} beside the program`);
      if (pack.kind !== 'site-pack') throw new Error('it is no site pack');
      const at = BUILTIN_SITE_PACKS.findIndex(({ id }) => id === pack.id);
      BUILTIN_SITE_PACKS.splice(at < 0 ? BUILTIN_SITE_PACKS.length : at, at < 0 ? 0 : 1, pack);
    } catch (error) { console.error(`Waymark leaves out ${file}: ${error instanceof Error ? error.message : String(error)}`); }
  }
}
takeInPacksBeside(fromRoot('site-packs'));

/** Recipes that ship with Waymark (#94). Those that only read run as they are (#330); the others are installed first, like any plaza package. */
export const BUILTIN_RECIPES: PackageManifest[] = [watchHotLists, watchAccounts, watchWords, watchPrices, watchPages, creatorsTracker]
  .map(raw => parseManifest(raw, `built-in recipe ${(raw as { id?: string }).id}`));
