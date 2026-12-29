import { lookup } from 'node:dns/promises';
import { isDeepStrictEqual } from 'node:util';
import { isPrivateAddress } from '../../core/privateAddress.js';
import { feedKey, type NetworkOptions, type PublicList } from '../../core/networkSettings.js';
import { inThreadUntil } from '../../core/thread.js';
import { host as computer } from '../../platform.js';
import { feedOfPage, listedFeeds, USUAL_FEEDS } from './feedIndex.js';
import { suggestResolvers, uncoveredHosts, type ResolverSuggestion } from './nodeResolvers.js';
import { readLimited } from './mihomo.js';
import { publicHost, withoutIntruders } from './outside.js';
import { parseFeed, type FeedResolverNeeds, type ParsedFeed, type PoolNode } from './subscriptions.js';

type Regions = Record<string, string>;
/** `shortSince`: since when not all of its lists could be read. */
interface Page { nodes: PoolNode[]; needs: FeedResolverNeeds; uncovered: number; lists?: number; shortSince?: number }
/** What was read of one address, and what to ask with so that an unchanged file is not sent again. */
interface Copy { parsed: ParsedFeed; text: string; regions: Regions; tag?: string; modified?: string }
/** One reading of a source: the copies the last one left, and those this one has a use for. */
interface Reading { regions: Regions; before: ReadonlyMap<string, Copy>; used: Map<string, Copy> }
/** `lists`: the address holds no nodes and names that many lists, whose nodes these are. `missed`: so many more did not come just now, and nobody has a copy of them. */
export interface ReadFeed extends ParsedFeed { lists?: number; missed?: number }

const SUBSCRIPTIONS = new URL('./subscriptions.js', import.meta.url).href;
/** A second of reading for each megabyte is usual, and thousands of nodes fit into this. A longer text is worth the start of a thread. */
const SHORT_TEXT = 64 * 1024;
const PATIENCE_MS = 12_000;

/**
 * How many lists are read of a page that names them, unless somebody says otherwise: a blog's feed carries its last ten
 * posts, and such sites put up two files a day. Age says little about them. Of four lists measured on one day, 0, 1, 2 and
 * 6 days old, the oldest answered best and gave half of the 146 exits.
 */
export const USUAL_LISTS = 20;
/** Not every link that looks like a list is one: so many are tried for each that is wanted. */
const TRIES = 3;
/** A file that is not there will not be there in a minute either. A line, a name server or a site that is slow may well be better by then. */
const forNow = (error: unknown): boolean => { const [, status] = /^HTTP (\d{3})$/.exec((error as Error).message) ?? []; return !status || Number(status) >= 500 || status === '408' || status === '429'; };
/** The nodes of a list that anybody can read, as such: without those that nobody is to have. */
const everybodys = (nodes: PoolNode[]): PoolNode[] => withoutIntruders(nodes.map(node => ({ ...node, shared: true as const })));

/** What was last read of each subscription, by feedKey: positions change when one is removed, also during a read. */
export class FeedBook {
  private readonly pages = new Map<string, Page>();
  /** By source, and there by address: a page names other files tomorrow, and those of today go with the page. */
  private readonly copies = new Map<string, ReadonlyMap<string, Copy>>();
  constructor(private readonly closed: AbortSignal, private readonly fetchFeed: typeof fetch,
    private readonly resolve: (host: string) => Promise<Array<{ address: string }>> = host => lookup(host, { all: true })) {}

  nodes(url: string): PoolNode[] | undefined { return this.pages.get(feedKey(url))?.nodes; }
  /** How many lists the nodes of a subscription are from, where its address only names them. */
  lists(url: string): number | undefined { return this.pages.get(feedKey(url))?.lists; }
  /** Whether some of its lists have not come yet. After `forMs` they are not waited for any more: a page may name one that never comes. */
  short(url: string, forMs: number): boolean { const since = this.pages.get(feedKey(url))?.shortSince; return since !== undefined && computer.uptimeMs() - since < forMs; }

  /** Forgets every subscription but these, and what was read to see whether an address is one. */
  keep(urls: string[]): void {
    const known = new Set(urls.map(feedKey));
    for (const read of [this.pages, this.copies]) for (const feed of [...read.keys()]) if (!known.has(feed)) read.delete(feed);
  }

  /** Reads a subscription without keeping it. The error names no address. */
  async read(url: string, regions: Regions): Promise<ParsedFeed> {
    const { parsed } = await this.reading(url, regions, reading => this.get(url, reading, false));
    if (!parsed.nodes.length) throw new Error('No supported nodes');
    return parsed;
  }

  /** Reads a list for everybody, or the lists a page names. What they say about resolvers is about whoever made them; only a provider's own feed is worth the question. */
  readPublic({ url, latest = USUAL_LISTS }: PublicList, regions: Regions): Promise<ReadFeed> {
    return this.reading(url, regions, async reading => {
      const page = await this.get(url, reading, true), needs = { patterns: [], proxyServer: false };
      const { lists, missed } = page.parsed.nodes.length ? { lists: [], missed: 0 } : await this.newest(await this.named(page.text, url, reading), latest, reading);
      const nodes = [...everybodys(page.parsed.nodes), ...lists.flat()];
      if (!nodes.length) throw new Error('No supported nodes');
      return { nodes, needs, ...(lists.length ? { lists: lists.length } : {}), ...(missed ? { missed } : {}) };
    });
  }

  /** What a reading had no use for is forgotten when it is through. One that fails leaves things as they were. */
  private async reading<T>(url: string, regions: Regions, read: (reading: Reading) => Promise<T>): Promise<T> {
    const source = feedKey(url), used = new Map<string, Copy>();
    const found = await read({ regions, before: this.copies.get(source) ?? new Map(), used });
    this.copies.set(source, used);
    return found;
  }

  /** The lists a page names, or those its feed names: a blog's front page has only the titles of its posts. */
  private async named(text: string, url: string, reading: Reading): Promise<string[]> {
    const own = listedFeeds(text, url), feed = feedOfPage(text, url);
    if (own.length) return own;
    for (const address of feed ? [feed] : USUAL_FEEDS.map(path => new URL(path, url).href)) {
      const names = await this.elsewhere(address, reading).then(copy => listedFeeds(copy.text, address), () => []);
      if (names.length) return names;
    }
    return [];
  }

  /** The nodes of the first lists that have some, in the order of the page. A list that cannot be read now counts with what it had. */
  private async newest(urls: string[], wanted: number, reading: Reading): Promise<{ lists: PoolNode[][]; missed: number }> {
    const found: PoolNode[][] = [], waiting = urls.slice(0, wanted * TRIES), { before, used } = reading;
    let missed = 0;
    while (found.length < wanted && waiting.length) {
      const read = await Promise.all(waiting.splice(0, wanted - found.length).map(async url => {
        const copy = await this.elsewhere(url, reading).catch((error: unknown) => { const had = before.get(url); if (!had && forNow(error)) missed++; return had; });
        if (copy) used.set(url, copy);
        return everybodys(copy?.parsed.nodes ?? []);
      }));
      found.push(...read.filter(nodes => nodes.length));
    }
    return { lists: found, missed };
  }

  /**
   * An address that a page or a redirect named, and not the person: it has to lead to the internet, whatever its name says.
   * The request looks the name up once more and may be told something else, so this stops what is there by mistake and not
   * whoever tries. All they would get is a request without cookies whose answer nobody sees, as any page in a browser can
   * send it, too.
   */
  private async outside(url: string): Promise<void> {
    const target = new URL(url), late = this.patience(), gaveUp = new Promise<never>((_resolve, reject) => { late.addEventListener('abort', () => reject(late.reason as Error), { once: true }); });
    const addresses = await Promise.race([this.resolve(target.hostname.replace(/^\[|\]$/g, '')), gaveUp]).catch(() => []);
    if (!/^https?:$/.test(target.protocol) || !publicHost(target) || !addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) throw new Error('The page names no address on the internet');
  }

  private async elsewhere(url: string, reading: Reading): Promise<Copy> { await this.outside(url); return await this.get(url, reading, true); }

  private patience(): AbortSignal { return AbortSignal.any([this.closed, AbortSignal.timeout(PATIENCE_MS)]); }

  /** A subscription that leads elsewhere is refused, as its address is a key. A public address may have moved. */
  private async open(url: string, headers: Record<string, string>, follow: boolean): Promise<Response> {
    const signal = this.patience();
    for (let hop = 0; ; hop++) {
      const response = await this.fetchFeed(url, { signal, redirect: follow ? 'manual' : 'error', credentials: 'omit', headers });
      const next = follow && [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null;
      if (!next) return response;
      void response.body?.cancel().catch(() => undefined);
      if (hop === 3 || !URL.canParse(next, url)) throw new Error('The address leads on and on');
      url = new URL(next, url).href;
      await this.outside(url);
    }
  }

  private async get(url: string, { regions, before, used }: Reading, anyones: boolean): Promise<Copy> {
    const known = before.get(url), same = known && isDeepStrictEqual(known.regions, regions) ? known : undefined;
    const headers = { ...(same?.tag ? { 'if-none-match': same.tag } : {}), ...(same?.modified ? { 'if-modified-since': same.modified } : {}) };
    const response = await this.open(url, headers, anyones);
    if (response.status === 304 && same) { used.set(url, same); return same; }
    const text = (await readLimited(response, 2 * 1024 * 1024)).toString('utf8'), parsed = await this.parse(text, regions, anyones);
    const tag = response.headers.get('etag') ?? undefined, modified = response.headers.get('last-modified') ?? undefined;
    const copy: Copy = { parsed, text: parsed.nodes.length ? '' : text, regions, tag, modified };
    used.set(url, copy);
    return copy;
  }

  /** Whoever writes a list can write one that takes the reader of YAML minutes, and everybody would wait for it here. A thread can be ended. */
  private async parse(...work: Parameters<typeof parseFeed>): Promise<ParsedFeed> {
    if (work[0].length <= SHORT_TEXT) return parseFeed(...work);
    return await inThreadUntil<typeof parseFeed>(this.patience(), SUBSCRIPTIONS, 'parseFeed', ...work);
  }

  /** Keeps what was read. Returns how many hosts need a resolver nobody approved, when that number is a new one. */
  put(url: string, { nodes, needs, lists, missed }: ReadFeed, resolvers: NetworkOptions['resolvers']): number | undefined {
    const feed = feedKey(url), before = this.pages.get(feed);
    const tagged = nodes.map(node => ({ ...node, feed })), uncovered = uncoveredHosts(tagged, needs, resolvers);
    this.pages.set(feed, { nodes: tagged, needs, uncovered, ...(lists ? { lists } : {}), ...(missed ? { shortSince: before?.shortSince ?? computer.uptimeMs() } : {}) });
    return uncovered && uncovered !== before?.uncovered ? uncovered : undefined;
  }

  uncovered(urls: string[]): Array<{ subscription: number; hosts: number }> {
    return urls.flatMap((url, index) => { const hosts = this.pages.get(feedKey(url))?.uncovered ?? 0; return hosts > 0 ? [{ subscription: index + 1, hosts }] : []; });
  }

  /** What to approve for the hosts of nodes that failed. Hosts that work need no other resolver, whatever their feed says. */
  suggestions({ subscriptions, resolvers }: NetworkOptions, failed: PoolNode[]): ResolverSuggestion[] {
    return subscriptions.flatMap((url, index) => {
      const feed = feedKey(url), page = this.pages.get(feed);
      return page ? suggestResolvers(index + 1, failed.filter(node => node.feed === feed), page.needs, resolvers) : [];
    });
  }
}
