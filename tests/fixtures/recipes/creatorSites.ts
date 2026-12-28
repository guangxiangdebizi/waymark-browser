import type { TargetWay } from '../../../src/core/plaza/sitePack.js';
import type { RecipeDriver, RecipePage, RowsRead, RowsSpec } from '../../../src/ecosystem/recipes/driver.js';

/**
 * Two offline creator sites for the works tracker (#139), shaped like the pages of 2026-12-19: Bilibili's search by
 * name keeps its results in the rendered page's state (`__pinia…result`, rows with `mid`, `pubdate` in seconds, `play`),
 * Douyin's creator page loads its list in its own response (`/aweme/v1/web/aweme/post/`, `aweme_list`, counters under
 * `statistics`, no views). Nothing here reaches a network.
 */

export interface Creator { site: 'bilibili.com' | 'douyin.com'; creatorId: string; creatorName: string; group?: string }

const DAY = 86_400;
const BASE = Date.UTC(2026, 11, 19) / 1000;

export class CreatorSites {
  /** Every address a page was opened at, in order. */
  readonly visits: string[] = [];
  /** Creator pages the site refuses with a 412, as the creator page did on 4 of 6 exits. */
  readonly refusedCreatorPages = new Set<string>();
  /** Douyin shows its captcha to everyone from now on. */
  captcha = false;
  /** Bilibili moved its results in the page's state: a redesign that only a new pack can follow. */
  redesigned = false;
  /** Names that changed since the list was made: the old name finds other people's works. */
  readonly renamed = new Map<string, string>();
  /** Called before each page opens, with how many were opened before: a test stops the run here. */
  beforeOpen?: (opened: number) => void;

  constructor(readonly creators: Creator[]) {}

  /** The works a creator has: n of them, newest first, a day apart. */
  works(creator: Creator, n = 3) {
    return Array.from({ length: n }, (_v, i) => {
      const at = BASE - i * DAY, id = `${creator.creatorId}-${i + 1}`;
      return creator.site === 'bilibili.com'
        ? { bvid: `BV${id}`, mid: Number(creator.creatorId), title: `${creator.creatorName} #${i + 1}`, pubdate: at, duration: '3:21', play: 1000 + i, like: 80 + i, favorites: 12, review: 9, danmaku: 4 }
        // A work whose counters the list leaves out: they stay missing, never 0.
        : { aweme_id: id, desc: `${creator.creatorName} #${i + 1}`, create_time: at, duration: 15_000, statistics: i === 2 ? {} : { digg_count: 500 + i, comment_count: 30, share_count: 7, collect_count: 11 } };
    });
  }

  read(url: string, spec: RowsSpec): RowsRead {
    const address = new URL(url);
    if (address.host === 'search.bilibili.com') {
      const name = address.searchParams.get('keyword') ?? '';
      const bilibili = this.creators.filter(item => item.site === 'bilibili.com');
      const now = bilibili.find(item => (this.renamed.get(item.creatorId) ?? item.creatorName) === name);
      // The old name of a renamed creator finds a namesake's works, not theirs.
      const old = bilibili.some(item => this.renamed.has(item.creatorId) && item.creatorName === name);
      const result = now ? this.works(now) : old ? [{ bvid: 'BVother', mid: 1, title: name, pubdate: BASE, duration: '1:00', play: 5, like: 1, favorites: 0, review: 0, danmaku: 0 }] : [];
      const state = this.redesigned ? { __pinia: { search: { list: result } } } : { __pinia: { searchTypeResponse: { searchTypeResponse: { result } } } };
      return { url, title: `${name}-哔哩哔哩_bilibili`, status: 200, rows: spec.state ? pick(state, spec.state) : [] };
    }
    if (address.host === 'space.bilibili.com') {
      const id = address.pathname.split('/')[1];
      if (this.refusedCreatorPages.has(id)) return { url, title: '412 Precondition Failed', status: 412, rows: [], code: -412 };
      const creator = this.creators.find(item => item.creatorId === id)!;
      return { url, title: creator.creatorName, status: 200, rows: spec.state ? pick({ __INITIAL_STATE__: { upload: this.works(creator) } }, spec.state) : [] };
    }
    if (address.host === 'www.douyin.com') {
      if (this.captcha) return { url, title: '验证码', status: 200, rows: [], matched: ['#captcha_container'] };
      const creator = this.creators.find(item => item.site === 'douyin.com' && address.pathname === `/user/${item.creatorId}`);
      const json = { status_code: 0, aweme_list: creator ? this.works(creator) : [] };
      return { url, title: creator?.creatorName ?? '', status: 200, rows: spec.response && spec.path ? pick(json, spec.path) : [] };
    }
    throw new Error(`the offline sites have no ${url}`);
  }

  driver(): RecipeDriver {
    let url = 'about:blank';
    const page: RecipePage = {
      url: async () => url,
      navigate: async to => { url = to; return { url, status: 200 }; },
      act: async () => { throw new Error('the tracker only reads'); },
      upload: async () => { throw new Error('the tracker only reads'); },
      probe: async (_way: TargetWay) => ({ found: false }),
      readRows: async (to, spec, { max }) => {
        this.beforeOpen?.(this.visits.length);
        this.visits.push(to);
        url = to;
        const read = this.read(to, spec);
        return { ...read, rows: read.rows.slice(0, max) };
      },
      screenshot: async () => undefined
    };
    return { hold: () => () => undefined, open: async () => page };
  }
}

const pick = (from: unknown, path: string): unknown[] => {
  const found = path.split('.').reduce<unknown>((item, key) => item && typeof item === 'object' ? (item as Record<string, unknown>)[key] : undefined, from);
  return Array.isArray(found) ? found : [];
};

/** Ten creators, five on each site. */
export const TEN: Creator[] = [
  ...['山间小林', '阿木做饭', '夜跑的猫', '老周修车', '海边画画'].map((name, i) => ({ site: 'bilibili.com' as const, creatorId: String(100 + i), creatorName: name, group: 'tech' })),
  ...['小满日记', '城南旧事', '米粒的厨房', '骑行阿杰', '橘子汽水'].map((name, i) => ({ site: 'douyin.com' as const, creatorId: `MS4w${i}`, creatorName: name, group: 'life' }))
];
