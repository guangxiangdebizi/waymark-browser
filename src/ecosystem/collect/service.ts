import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import { systemMemoryReader } from '../../browser/hygiene/processMemory.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import { collectSettings } from '../../core/collectOptions.js';
import { readerZone } from '../../core/readerClock.js';
import { ANY_PAGE, targetOf, linesWithOneLink, targetOfLink, type Target } from '../../core/plaza/addresses.js';
import type { CollectStep } from '../../core/plaza/recipe.js';
import { siteName, type SitePackRef } from '../../core/plaza/sitePack.js';
import { exportTable, onClock, type TableFile, type TableFormat } from '../../core/tableExport.js';
import { createTranslator } from '../../i18n.js';
import type { VisitLedger } from '../../schedules/ledger.js';
import { SPARE_MB } from '../../schedules/moduleLane.js';
import { Collector, Lanes, type Collected, type CollectorPorts, type Visitor } from './collector.js';
import { columnsOf, honest, reportOf, short, textIn, type Reading, type Report, type Unknown, type Words } from './report.js';
import { COLLECTED_FILE, CollectedStore, KINDS, type CollectedKind, type Row, type Wanted } from './store.js';
import { VIEWS } from './views.js';
import { CollectVisitors } from './visitors.js';
import { variants, verifiedBoards, boardLine } from './boards.js';
import type { Source } from './store.js';
import { appendPosts, topicPlan } from './topicPosts.js';

/**
 * The ready-made strategies at work (#330): from what a person filled in to the targets, through the visitors to what is
 * kept, and from there to the sentence. It is one for each instance, so that the visitors, their number at once and what
 * was read before are the same for a run by hand, a schedule and an agent.
 */

export interface CollectAsk {
  step: Pick<CollectStep, 'view' | 'purposes'>;
  links: string[];
  sites: string[];
  words: string[];
  times?: number;
  percent?: number;
  when?: string;
  below?: number;
  pages?: number;
  boards?: string[];
  posts?: boolean;
  topics?: number;
  heading?: string;
  /** What is new is new for this set-up: a schedule, or else the form filled in by hand. The first that has read a target before says what it was. */
  setups: string[];
  run: string;
  manual: boolean;
  deadline: number;
  signal: AbortSignal;
  zone?: string;
  visits?: { enter(url: string, profile: string): Promise<void>; done(profile: string): void };
  onProgress?: (done: number, total: number, now: string) => void;
}
export const COLLECTED_KINDS = Object.keys(KINDS) as [CollectedKind, ...CollectedKind[]];
/** What of the outside world it needs besides the browser. */
export interface CollectPorts {
  packs(): SitePackRef[];
  ledger(): VisitLedger | undefined;
}

/** What a country did at a site counts for that long. */
const LATELY_MS = 14 * 86_400_000;
/** What is left of the time of a run for the report, when the last browser has been closed. */
const REPORT_MS = 20_000;
/** A subject in the name of a set-up, of which there are up to three. */
const SUBJECT_SIGNS = 24;
/** Purposes that are about one thing, which has a title and no name. */
const OF_ONE: ReadonlySet<string> = new Set(['work', 'product.offer', 'page.text']);

/** Mixed exports count observations, not distinct posts. Several readers can see one post. */
function overview(found: Row[], words: Words, zone: string) {
  const kinds = new Map<string, string>(Object.entries(KINDS).flatMap(([kind, purposes]) => purposes.map(purpose => [purpose, kind] as const)));
  const groups = new Map<string, { kind: string; site: string; total: number; readAt: string }>();
  for (const row of found) {
    const site = textIn(row.site), kind = kinds.get(textIn(row.list)) ?? textIn(row.list);
    const key = JSON.stringify([kind, site]), before = groups.get(key), readAt = textIn(row.readAt);
    groups.set(key, { kind, site: words.site(site), total: (before?.total ?? 0) + 1, readAt: before && before.readAt > readAt ? before.readAt : readAt });
  }
  const rows = [...groups.values()];
  if (new Set(rows.map(row => row.kind)).size < 2) return [];
  const { t } = words;
  return [{ name: t('各类采集汇总'), rows, columns: [
    { key: 'kind', label: t('类型') }, { key: 'site', label: t('网站') }, { key: 'total', label: t('条数') },
    { key: 'readAt', label: `${t('最后读取时间')} (${zone})`, show: onClock(zone) }
  ] }];
}
/** What the site calls a target: an account by its name, and a single post, product or page by its title. An id tells a person nothing. */
function calledBy({ target, about, rows }: Collected): string {
  const [row] = OF_ONE.has(target.purpose) ? rows : [];
  return short(textIn(about?.name) || textIn(row?.title) || textIn(row?.text) || target.label, 80);
}

export class Collecting {
  private opened?: CollectedStore;
  private readonly visitors: { take(run: string, onLeave: (profile: string) => void): Promise<Visitor> };
  private readonly lanes: Lanes;

  constructor(private readonly runtime: BrowserRuntime, broker: ChallengeBroker, private readonly root: string, private readonly ports: CollectPorts, visitors?: Collecting['visitors']) {
    this.visitors = visitors ?? new CollectVisitors(runtime, broker);
    const memory = systemMemoryReader();
    // Memory that cannot be measured is not known to be short.
    this.lanes = new Lanes(() => collectSettings(runtime.getConfig()).atOnce, () => memory.host().then(({ availableMb }) => availableMb, () => Infinity), SPARE_MB);
  }

  /** Made on the first use: who runs no strategy has no such file. */
  get store(): CollectedStore { return this.opened ??= new CollectedStore(this.root); }
  /** The same where it is there already. */
  private get known(): CollectedStore | undefined { return this.opened || existsSync(join(this.root, COLLECTED_FILE)) ? this.store : undefined; }

  private words(zone?: string, packs = this.ports.packs()): Words {
    const { uiLanguage } = this.runtime.getConfig(), { t, locale } = createTranslator(uiLanguage);
    return { t, locale, zone: zone ?? readerZone(this.runtime.getConfig()), site: site => { const pack = packs.find(({ id }) => id === `site.${site}`); return pack ? siteName(pack, locale) : site; }, now: Date.now() };
  }

  /** What the form asks for: each link by what it leads to, and each site by its list or by each word. */
  targets({ step, links, sites, words, boards }: Pick<CollectAsk, 'step' | 'links' | 'sites' | 'words' | 'boards'>, words_ = this.words()): { targets: Target[]; unknown: Unknown[] } {
    const packs = this.ports.packs(), anywhere = packs.find(({ id }) => id === ANY_PAGE), own = packs.filter(({ id }) => id !== ANY_PAGE), found: Target[] = [], unknown: Unknown[] = [];
    for (const line of links.flatMap(linesWithOneLink)) {
      const target = targetOfLink(line, own, step.purposes, anywhere), known = target?.short && this.known?.ledTo(target.url!);
      if (!target) { unknown.push({ line }); continue; }
      const led = known ? { ...known, url: target.url } : target;
      found.push({ ...led, label: this.known?.labelOf(led.key) ?? led.label });
    }
    for (const site of sites) {
      const pack = packs.find(({ id }) => id === `site.${site}`), purpose = step.purposes.find(name => pack?.sitePack.purposes?.[name]);
      if (!pack || !purpose) { unknown.push({ line: site }); continue; }
      const { inputs = {}, title } = pack.sitePack.purposes![purpose];
      if ('word' in inputs) for (const word of words) found.push(targetOf(pack, purpose, { word }, word));
      else found.push(targetOf(pack, purpose, {}, title ?? words_.site(site)));
    }
    if (step.view === 'lists') for (const line of boards ?? []) {
      const [site, name] = line.split(':'), pack = packs.find(item => item.id === `site.${site}`);
      const more = pack && name && pack.sitePack.purposes?.['hot.list'] ? variants(pack, name) : [];
      if (more.length) found.push(...more);
      else unknown.push({ line });
    }
    return { targets: [...new Map(found.map(target => [target.key, target])).values()], unknown };
  }

  /** What a set-up is about, as people call it, for its name. */
  subjects(ask: Pick<CollectAsk, 'step' | 'links' | 'sites' | 'words'>): string[] {
    const words = this.words();
    if (ask.links.length) return this.targets({ ...ask, sites: [] }, words).targets.map(({ label }) => short(label, SUBJECT_SIGNS));
    return ask.words.length && ask.step.purposes.includes('search.works') ? ask.words : ask.sites.map(words.site);
  }

  /** What was read up to now (store.ts search). Nothing is made where there is nothing yet. */
  search(ask: Wanted): Row[] { return this.known?.search(ask) ?? []; }
  /** The same as a file for other programs, all of it where nobody says how many. */
  exported({ limit = Infinity, ...ask }: Wanted, format: TableFormat): TableFile {
    const found = this.search({ ...ask, limit }), name = ['collected', ask.kind, ...[ask.site ?? []].flat(), ask.of, ...[ask.text ?? []].flat()].filter(Boolean).join(' ');
    if (format === 'json') return exportTable(format, { title: name, rows: found });
    const words = this.words(), zone = readerZone(this.runtime.getConfig()), show = onClock(zone);
    const rows = found.map(({ list, site, ...row }): Row => ({ ...honest(row), site: words.site(String(site)), purpose: list }));
    const more = format === 'csv' || ask.kind ? [] : overview(found, words, zone);
    return exportTable(format, { title: name, rows, more, columns: [...columnsOf(rows, words).map(({ key, label, time }) => time ? { key, label: `${label} (${zone})`, show } : { key, label }), { key: 'url', label: words.t('网址') }] });
  }

  /** What this set-up knew of a target, or, before its first time, the form filled in by hand; and which of them it was. */
  private before(setups: string[], key: string) {
    const known = setups.map(setup => ({ setup, before: this.store.before(setup, key) }));
    return known.find(({ before }) => before.last !== undefined) ?? known[0];
  }
  /** The same for the texts of a page, which are asked for after this look was kept. */
  private texts(setups: string[], key: string, except: string, most: number) { return setups.map(setup => this.store.texts(setup, key, except, most)).find(texts => texts.length) ?? []; }

  async collect(ask: CollectAsk): Promise<Report> {
    const words = this.words(ask.zone), { targets, unknown } = this.targets(ask, words), settings = collectSettings(this.runtime.getConfig());
    const readings = new Map<Target, Reading>(), sources = new Map<string, Source>();
    let done = 0, total = targets.length;
    const kept = (target: Target, collected: Collected) => {
      const { key } = collected.target, { setup, before } = this.before(ask.setups, key);
      readings.set(target, { ...collected, before, mine: item => this.store.mine(setup, key, item), history: item => this.store.history(key, item, ask.run), texts: most => this.texts(ask.setups, key, ask.run, most) });
      const { rows, about, kind, why, route, country, at } = collected;
      this.store.keep(ask.setups[0], ask.run, { target: { ...collected.target, label: calledBy(collected) }, at, rows, outcome: kind, ...(about ? { about } : {}), ...(why ? { why } : {}), ...(route ? { route } : {}), ...(country ? { country } : {}) });
      if (target.short && !collected.target.short) this.store.leads(target.url!, collected.target);
      ask.onProgress?.(++done, total, collected.target.label);
    };
    // Who was not looked at for longest goes first: a run that ends before its last page begins with that one the next time.
    const waited = new Map(targets.map(target => [target, ask.setups.flatMap(setup => this.store.lastLook(setup, target.key) ?? []).sort().at(-1) ?? '']));
    const queue = [...targets].sort((a, b) => waited.get(a)!.localeCompare(waited.get(b)!));
    const boards = ask.step.view === 'lists', ports = this.portsFor(ask, boards ? () => undefined : kept, sources);
    const batch = queue.length ? await new Collector(queue, ports, { tries: settings.tries, pages: ask.pages, deadline: ask.deadline - REPORT_MS, signal: ask.signal }).run() : new Map<Target, Collected>();
    if (boards) {
      await this.store.settled();
      for (const site of new Set(targets.map(target => target.site))) {
        const group = [...batch.values()].filter(result => result.target.site === site);
        const pack = ports.packOf(group[0]?.target.pack);
        for (const result of pack ? verifiedBoards(pack, group) : group) {
          const source = sources.get(result.target.key);
          if (source) {
            result.source = source;
            result.rows = result.rows.map((row, i) => ({ ...row, sourceFile: source.file, sourceLine: source.line, sourceRow: row.sourceRow ?? i }));
          }
          kept(result.target, result);
        }
      }
    }
    if (settings.keepRawDays) await this.store.forgetRaw(new Date(Date.now() - settings.keepRawDays * 86_400_000).toISOString().slice(0, 10));
    const { times, percent, heading, when, below } = ask;
    const report = reportOf(VIEWS[ask.step.view], targets.flatMap(target => readings.get(target) ?? []), unknown, { ...words, now: Date.now() }, { words: ask.words, times, percent, heading, when, below });
    if (boards && ask.posts) {
      // Five topics cost twenty searches with the shipped packs. The form owns the limit and the run owns the clock.
      const plan = topicPlan(targets.flatMap(target => readings.get(target) ?? []), ask.words, this.ports.packs(), ask.topics ?? 5);
      total += plan.targets.length;
      if (plan.targets.length) await new Collector(plan.targets, this.portsFor(ask, kept, sources), { tries: settings.tries, stopAtGate: true, deadline: ask.deadline - REPORT_MS, signal: ask.signal }).run();
      appendPosts(report, plan, readings, words);
    }
    this.store.told(ask.run);
    return report;
  }

  private portsFor(ask: CollectAsk, onDone: (target: Target, collected: Collected) => void, sources: Map<string, Source>): CollectorPorts {
    const { store } = this, packs = this.ports.packs(), own = packs.filter(({ id }) => id !== ANY_PAGE), since = new Date(Date.now() - LATELY_MS).toISOString();
    const placeOf = (url: string, exit: string) => this.ports.ledger()?.place(url, exit);
    return {
      packOf: id => packs.find(pack => pack.id === id),
      linkTarget: url => targetOfLink(url, own, ask.step.purposes),
      visitor: () => this.visitors.take(ask.run, profile => ask.visits?.done(profile)),
      moved: ({ name }) => ask.visits?.done(name),
      lanes: this.lanes,
      enter: async (url, visitor) => { await ask.visits?.enter(url, visitor.name); },
      // The computer's own line has no other to give way to. Somebody who starts a run by hand wants to see how the site is now.
      resting: (url, exit) => { const place = placeOf(url, exit); return Boolean(place && (exit.startsWith('pool:') || !ask.manual) && this.ports.ledger()!.restOf(place, Date.now())); },
      rest: (url, exit, profile, reason) => { const place = placeOf(url, exit); if (place) this.ports.ledger()!.refused(place, { reason, profile }, Date.now()); },
      welcome: (site, country) => store.welcome(site, country, since),
      lastFrom: ({ key }) => this.before(ask.setups, key).before.country,
      suits: ({ key, pack, inputs }, [row]) => {
        const at = inputs.url && URL.canParse(inputs.url) ? new URL(inputs.url).hostname.replace(/^www\./, '') : '', currency = textIn(row?.currency);
        const wanted = packs.find(({ id }) => id === pack)?.sitePack.access?.money?.[at] ?? textIn(this.before(ask.setups, key).before.rows[0]?.currency);
        return !currency || !wanted || currency === wanted;
      },
      onAnswer: (target, { kind, why, country }, { raw, url, route, status }) => {
        const at = new Date().toISOString();
        store.tried(target.site, country, kind, at);
        const visit = { at, run: ask.run, target: target.key, kind, why, route, status, country };
        if (target.purpose === 'hot.list') void store.keepRaw(target.site, boardLine(target, visit, raw), source => sources.set(target.key, source));
        else void store.keepRaw(target.site, { ...visit, url, ...raw });
      },
      onDone
    };
  }

  async close(): Promise<void> { const { opened } = this; this.opened = undefined; await opened?.settled(); opened?.close(); }
}

