import { ANY_PAGE, targetOfLink } from '../../src/core/plaza/addresses.js';
import { sitePackSchema, type SitePackRef } from '../../src/core/plaza/sitePack.js';
import { Collector, Lanes, NO_EXIT, RESTING, type Collected, type CollectorPorts, type Exit, type Visitor, type Worth } from '../../src/ecosystem/collect/collector.js';
import type { Look, Looked } from '../../src/ecosystem/collect/read.js';

/** Two made-up sites: one hands out JSON, the other is read by looking. */
export const pack = (id: string, sitePack: Record<string, unknown>): SitePackRef => ({ id: `site.${id}`, version: '1.0.0', sitePack: sitePackSchema.parse({ lastVerified: '2026-12-26', origins: [`https://${id}`], ...sitePack }) });
export const clips = pack('clips.example', {
  short: ['c.example'], addresses: [{ match: '^clips\\.example/u/(\\w+)', purpose: 'creator.works', inputs: { user: '$1' }, label: '$1' }],
  refusals: [{ when: 'code -352', scope: 'site', match: { codes: [-352] } }],
  purposes: { 'creator.works': { inputs: { user: 'string' }, routes: [{ id: 'api', surface: 'space', open: 'https://clips.example/u/{user}', rows: { response: '/api/works', path: 'list' }, about: { rows: { response: '/api/works', path: 'owner' }, fields: { name: 'name', followers: 'fans (count)' } } }],
    fields: { id: 'id', title: 'title', url: { template: 'https://clips.example/v/{id}' }, published: 'at (unix s)', views: 'views (count)' } } }
});
/** Any page, by its own data. */
export const anywhere: SitePackRef = { id: ANY_PAGE, version: '1.0.0', sitePack: sitePackSchema.parse({ lastVerified: '2026-12-26', purposes: { 'creator.works': { inputs: { url: 'string' }, routes: [{ id: 'page', surface: 'page', open: '{url}', rows: { script: 'script', path: 'list' } }], fields: { id: 'id', title: 'title' } } } }) };

/** A shop that says its prices in its own data. */
export const shop = pack('shop.example', {
  addresses: [{ match: '^shop\\.example/p/([\\w-]+)', purpose: 'creator.works', inputs: { url: 'https://$0' }, label: '$1' }],
  purposes: { 'creator.works': { one: true, inputs: { url: 'string' }, routes: [{ id: 'page', surface: 'product', open: '{url}', rows: { script: 'script', find: ['name,offers', 'name,hasVariant'] } }],
    fields: { id: ['sku', 'name'], title: 'name', url: 'offers.url', price: ['offers.price (price)', 'hasVariant.offers.price (price)'], available: 'offers.availability (stock)' }, expect: { minRows: 1, counters: ['price'] } } }
});

/** What the site shows of a page to whoever comes through an exit. */
export type Shows = (url: string, exit: string) => Partial<Looked> & { json?: unknown; breaks?: string };
export interface CollectLab {
  exits?: Exit[];
  shows: Shows;
  /** Exits a site has had its visits from. */
  paced?: string[];
  resting?: string[];
  atOnce?: number;
  tries?: number;
  deadline?: number;
  signal?: AbortSignal;
  welcome?: (site: string, country?: string) => number;
  lastFrom?: string;
  /** Whether what was read can be held against what was read before. */
  suits?: CollectorPorts['suits'];
  /** How long a page takes, in ms. */
  takes?: number;
  /** What a visitor meets that wants to come, by its number: it is not let in to the pool. */
  comes?: (n: number) => void;
  packs?: SitePackRef[];
  purposes?: string[];
  /** The places of another run. */
  lanes?: Lanes;
}

/** A collector whose visitors have exits from a table and whose pages are what `shows` says. */
export function collectLab(lab: CollectLab) {
  const taken = new Set<string>(), visits: Array<{ url: string; exit: string; by: string; answerMs?: number }> = [], rests: Array<{ url: string; exit: string; reason: string }> = [], renewed: string[] = [], answers: string[] = [], moves: string[] = [];
  let made = 0, open = 0, most = 0;
  const exits = lab.exits, resting = new Set(lab.resting);
  const visitor = async (): Promise<Visitor> => {
    const name = `v${++made}`;
    lab.comes?.(made);
    let here: Exit | undefined;
    const go = (exit: Exit | undefined) => { if (here) taken.delete(here.id); here = exit; if (here) taken.add(here.id); };
    open++; most = Math.max(most, open);
    return {
      name, exit: () => exits ? here : { id: 'direct' },
      settle: async (worth: Worth, leave: boolean) => {
        if (!exits) return !leave && worth({ id: 'direct' }) !== undefined || RESTING;
        if (!leave && here && worth(here) !== undefined) return true;
        const best = exits.filter(exit => !taken.has(exit.id)).flatMap(exit => { const rank = worth(exit); return rank === undefined ? [] : [{ exit, rank }]; }).sort((a, b) => b.rank - a.rank)[0];
        if (best) go(best.exit);
        return best ? true : exits.length ? RESTING : NO_EXIT;
      },
      page: async () => ({
        look: async (ask: Look): Promise<Looked> => {
          await new Promise(resolve => { setTimeout(resolve, lab.takes ?? 0); });
          const { json, breaks, ...shown } = lab.shows(ask.url, here?.id ?? 'direct');
          if (breaks) throw new Error(breaks);
          visits.push({ url: ask.url, exit: here?.id ?? 'direct', by: name, answerMs: ask.answerMs });
          return { held: ask.places.map(() => ({ data: json === undefined ? [] : [json] })), url: ask.url, raw: { json }, ...shown };
        },
        screenshot: async () => undefined
      }),
      renew: async () => { renewed.push(name); },
      leave: async () => { open--; go(undefined); }
    };
  };
  const packs = lab.packs ?? [clips, shop], purposes = lab.purposes ?? ['creator.works'], ports: CollectorPorts = {
    packOf: id => [...packs, anywhere].find(item => item.id === id), linkTarget: url => targetOfLink(url, packs, purposes), visitor, lanes: lab.lanes ?? new Lanes(() => lab.atOnce ?? 1, undefined, 0, 5),
    enter: async (_url, by) => { if (lab.paced?.includes(by.exit()?.id ?? 'direct')) throw Object.assign(new Error('site_paced'), { code: 'SITE_PACED' }); },
    resting: (_url, exit) => resting.has(exit), rest: (url, exit, _by, reason) => { rests.push({ url, exit, reason }); resting.add(exit); },
    welcome: lab.welcome ?? (() => 0.5), lastFrom: () => lab.lastFrom, suits: lab.suits ?? (() => true), moved: ({ name }) => { moves.push(name); }, onAnswer: (target, attempt) => { answers.push(`${target.label} ${attempt.exit} ${attempt.kind}`); }, onDone: () => undefined
  };
  const run = async (...links: string[]): Promise<Collected[]> => {
    const targets = links.map(link => targetOfLink(link, packs, purposes, anywhere)!), collector = new Collector(targets, ports, { tries: lab.tries ?? 8, deadline: lab.deadline ?? Date.now() + 60_000, signal: lab.signal ?? new AbortController().signal });
    const found = await collector.run();
    return targets.flatMap(target => found.get(target) ?? []);
  };
  return { run, ports, visits, rests, renewed, moves, answers, most: () => most, open: () => open };
}
export const works = (user: string, ...ids: number[]) => ({ code: 0, owner: { name: user.toUpperCase(), fans: '1.2万' }, list: ids.map(id => ({ id, title: `work ${id}`, at: 1_790_000_000 + id, views: id * 100 })) });
