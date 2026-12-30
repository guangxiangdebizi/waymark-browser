import type { Frame, Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import type { ChallengeSummary, RefInfo } from '../../core/options.js';
import type { WholeStops } from '../../core/readTypes.js';
import { usage, WaymarkError } from '../../errors.js';
import type { PasskeyNotice } from '../input/passkeys.js';
import type { PageRef } from '../PageRef.js';
import { bounded, domRead } from '../runtimeHelpers.js';
import type { ActInput } from '../session/actTypes.js';
import { safePageTitle } from '../session/ReadinessWaiter.js';
import { looking } from '../session/looking.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';
import { extractScript, type ExtractPart, type ExtractPass } from './extractScript.js';
import { ItemList, layoutChanges, layoutOf, parseExtract, type ExtractItem, type ExtractRequest, type ExtractSpec, type SeenItem } from './extractSpec.js';
import { evalInRefWorld, REGISTRY_SOURCE } from './refWorld.js';
import { childFrames, framesNote } from './shownFrames.js';
import type { WalkEnd, WalkLimits } from './walkThrough.js';
import { WholeItems, type Pass } from './wholeItems.js';

/** How long a list may take to show more after it was scrolled, and how often it is looked at meanwhile. */
const MORE_MS = 2500;
const LOOK_MS = 250;
/** One look takes in this many items besides those asked for, as a list that loads may repeat some. */
const ONE_PASS = 5000;
/** So many scrolls that moved the page and showed nothing new end it. */
const STALLED = 3;
/** Most of what the scroller shows: what was at the bottom is still there, so nothing is passed over. */
const SCROLL_SHARE = 0.8;
/** A list that is there already is passed in larger steps, but not in one. */
const MOST_SCREENS = 4;
/** What the element that scrolls an item shows at once, a box around it or the page, and how far below that the item ends. */
const scrollerOf = (ref = '') => `(() => {${DEEP_DOM_SOURCE}${REGISTRY_SOURCE}
    const el = registry.at.get(${JSON.stringify(ref)})?.deref(), bottom = el && el.isConnected ? el.getBoundingClientRect().bottom : 0;
    for (let n = el; n && n !== document.scrollingElement; n = composedParent(n)) {
      if (!/auto|scroll/.test(getComputedStyle(n).overflowY) || n.scrollHeight <= n.clientHeight + 1) continue;
      return { height: Math.min(n.clientHeight, innerHeight), below: bottom - n.getBoundingClientRect().bottom };
    }
    return { height: innerHeight, below: bottom - innerHeight };
  })()`;

export type Extracted = Awaited<ReturnType<Extraction['run']>>;
type Seen = Pass & PasskeyNotice & { challenge?: ChallengeSummary };
/** What a request found. `whole`: whether that is everything. */
interface Gathered { items: ExtractItem[]; pass: Seen; layout: string; stopped?: WalkEnd; scrolls: number; duplicates: number; whole?: boolean; several?: Record<string, number>; elsewhere?: number; note?: string }

export interface ExtractionDeps {
  /** One scroll as an agent would make it: with its input, its safety checks and its entry in the ledger. */
  act(input: ActInput): Promise<unknown>;
  perception: { walking<T>(pageId: number, page: Page, stops: WholeStops, work: (limits: WalkLimits) => Promise<T>): Promise<T | undefined> };
}

/** `finding`: what was looked for and not found, without the advice that follows it in the message. */
export class LayoutChanged extends WaymarkError {
  constructor(readonly finding: string, advice: string, data: Record<string, unknown>) { super('LAYOUT_CHANGED', `${finding} ${advice}`, data); }
}

/** `read {each, fields}`: values from a page with the element each came from, without a script in the page (#186). */
export class Extraction {
  constructor(private readonly s: RuntimeState, private readonly deps: ExtractionDeps) {}

  async run(pageRef: PageRef | undefined, request: ExtractRequest) {
    const spec = parseExtract(request);
    const target = await this.s.ops.enter(pageRef, spec.scrolls || spec.whole ? 'write' : 'read'), pageId = target.id, page = this.s.page(pageId);
    const started = Date.now(), url = page.url();
    const { items, pass, layout, stopped, scrolls, duplicates, whole, several = pass.many, elsewhere, note } = spec.whole ? await this.whole(pageId, page, spec) : await this.onTheWay(pageId, page, spec, url);
    const title = await safePageTitle(page, this.s.titles.get(pageId) ?? ''), missing = this.countMissing(items), moves = Boolean(spec.scrolls || spec.whole);
    this.s.audit.record({ pageId, action: 'read', before: { url, title }, after: { url: page.url(), title }, durationMs: Date.now() - started, status: 'success', detail: { extract: true, fields: Object.keys(spec.fields).length, items: items.length, missing: Object.values(missing).reduce((a, b) => a + b, 0), ...(moves ? { scrolls } : {}), ...(stopped ? { stopped } : {}), ...(whole === undefined ? {} : { whole }) } });
    return {
      pageId, ...this.s.echo(target), url, title, layout, count: items.length, items,
      ...(Object.keys(missing).length ? { missing } : {}), ...(Object.keys(several).length ? { firstOfSeveral: several } : {}),
      ...(pass.skipped ? { skipped: pass.skipped } : {}), ...(duplicates ? { duplicates } : {}), ...(elsewhere ? { elsewhere } : {}),
      ...(whole === undefined ? {} : { whole }), ...(note ? { note } : {}), ...(stopped ? { stopped } : {}), ...(moves ? { scrolls } : {}), ...(stopped === 'maxItems' && !spec.whole && pass.matched > items.length ? { onPage: pass.matched } : {}),
      ...this.s.idleNotice(pageId), ...(pass.passkey ? { passkey: pass.passkey } : {}), ...(pass.challenge ? { challenge: pass.challenge } : {})
    };
  }

  /** The items that are there, and with `scrolls` those that come when the list is scrolled from where it stands. */
  private async onTheWay(pageId: number, page: Page, spec: ExtractSpec, url: string): Promise<Gathered> {
    const list = new ItemList(spec.key, spec.maxItems);
    let pass = await this.look(pageId, page, spec), challenge = pass.challenge;
    list.add(pass.items);
    const layout = this.checked(pageId, spec, pass, list.items);
    let scrolls = 0, idle = 0, stopped: WalkEnd | undefined = pass.matched - pass.skipped > spec.maxItems ? 'maxItems' : undefined;
    while (spec.scrolls && !stopped) {
      if (list.items.length >= spec.maxItems) { stopped = 'maxItems'; break; }
      if (scrolls >= spec.scrolls) { stopped = 'scrolls'; break; }
      const { moved, arrived } = await this.scroll(pageId, page, pass.items.at(-1));
      scrolls++;
      const more = await this.more(pageId, page, spec, list, url, moved, arrived);
      if (more === 'moved') { stopped = 'moved'; break; }
      pass = more.pass; challenge = pass.challenge ?? challenge;
      idle = more.added || !arrived ? 0 : idle + 1;
      if (!more.added && !moved) stopped = 'end';
      else if (idle >= STALLED) stopped = 'stalled';
    }
    return { items: list.items, pass: { ...pass, challenge }, layout, stopped, scrolls, duplicates: list.duplicates };
  }

  /** The items of everything that scrolls, the page being put back afterwards (#269). */
  private async whole(pageId: number, page: Page, spec: ExtractSpec): Promise<Gathered> {
    // The first look finds the list, and with it what has to be scrolled.
    let pass = await this.look(pageId, page, spec);
    const list = new WholeItems(this.s, pageId, page, spec, {
      first: () => this.look(pageId, page, spec),
      read: async (where, frame, part) => this.known(pageId, { ...await this.read(pageId, where, spec, this.s.timeout(), part), frame, url: where.url() }, where),
      check: (found, items) => this.checked(pageId, spec, found, items)
    });
    const done = await looking<{ gone?: Awaited<ReturnType<WholeItems['gather']>> }>(this.s, pageId, async () => ({ gone: await this.deps.perception.walking(pageId, page, { ...(spec.scrolls ? { scrolls: spec.scrolls } : {}), timeoutMs: spec.timeoutMs }, limits => list.gather(limits, pass)) }));
    const challenge = done.challenge ?? pass.challenge;
    if (done.gone) return { ...done.gone, pass: { ...pass, skipped: 0, challenge } };
    // Nothing scrolls, or nothing may be moved: what is there is what there is to give.
    pass = list.still ?? pass;
    const items = pass.items.slice(0, spec.maxItems).map(({ several: _several, place: _place, ...item }) => item);
    return { items, pass: { ...pass, challenge }, layout: this.checked(pageId, spec, pass, items), scrolls: 0, duplicates: 0, whole: Boolean(list.still), ...(list.still ? { stopped: 'end' as const } : {}) };
  }

  /** Reads what is there now. The document of the page comes first; without an item in it, the frames on show are asked. */
  private async look(pageId: number, page: Page, spec: ExtractSpec): Promise<Seen> {
    return looking<Pass>(this.s, pageId, async () => {
      const own = { ...await domRead(this.read(pageId, page, spec, this.s.timeout() + 500), this.s.timeout()), url: page.url() };
      if (own.items.length || !spec.each) return this.known(pageId, own, page);
      const { list, silent, left } = await childFrames(page, false);
      for (const { frame, at } of list) {
        const inside = await bounded(this.read(pageId, at, spec, 3500), 3000).catch(() => { silent.push(frame); return undefined; });
        if (inside?.items.length) return this.known(pageId, { ...inside, frame, url: at.url() }, at);
      }
      return { ...own, unasked: framesNote(silent, left) };
    });
  }

  private async read(pageId: number, where: Page | Frame, spec: ExtractSpec, timeoutMs: number, part?: ExtractPart): Promise<ExtractPass> {
    try { return await this.s.refNumbers.hand(pageId, after => evalInRefWorld<ExtractPass>(where, extractScript(after, spec.each, spec.fields, part ? Number.MAX_SAFE_INTEGER : ONE_PASS + spec.maxItems, part), timeoutMs)); }
    catch (error) {
      const selector = /'([^']*)' is not a valid selector/.exec(error instanceof Error ? error.message : '');
      throw selector ? usage(`${JSON.stringify(selector[1])} is not a CSS selector.`, { each: 'li.result', fields: { title: 'h3', link: 'a@href' } }) : error;
    }
  }

  /** The refs of a reply can be acted on at once; those of controls stay when the next snapshot is taken. */
  private known(pageId: number, pass: Pass, where: Page | Frame): Pass {
    const refs = this.s.refs.get(pageId) ?? new Map<string, RefInfo>(), frames = this.s.refFrames.get(pageId) ?? new Map<string, Frame>();
    const note = (ref: string, name: string) => {
      if (!refs.has(ref)) refs.set(ref, { ref, role: 'text', name: name.slice(0, 180), nameInferred: true, snapshotId: '', ...(pass.frame ? { frame: pass.frame } : {}) });
      if (pass.frame) frames.set(ref, where as Frame);
    };
    for (const item of pass.items) {
      if (pass.frame) item.frame = pass.frame;
      note(item.ref, '');
      for (const [name, from] of Object.entries(item.from)) [from].flat().forEach((ref, at) => note(ref, String([item.values[name]].flat()[at] ?? '')));
    }
    this.s.refs.set(pageId, refs);
    this.s.refFrames.set(pageId, frames);
    return pass;
  }

  /** Data from a page that is no longer made the way the caller thinks is worse than none, so it is not returned. */
  private checked(pageId: number, spec: ExtractSpec, pass: Seen, items: readonly ExtractItem[]): string {
    const layout = layoutOf(spec, pass.marks);
    const changed = (reason: string, finding: string, advice: string, data: Record<string, unknown>) => {
      const error = new LayoutChanged(finding, advice, { page: pageId, reason, ...data, ...(pass.challenge ? { challenge: pass.challenge } : {}) });
      this.s.audit.record({ pageId, action: 'read', after: { url: pass.url, title: this.s.titles.get(pageId) ?? '' }, status: 'failure', error: error.message.slice(0, 200), detail: { extract: true, reason } });
      return error;
    };
    const seen = { matched: pass.matched, hidden: pass.hidden };
    if (!items.length && pass.matched) throw changed('no_items', `None of the ${pass.matched} items on page ${pageId} has any of the fields.`, 'The page is made differently, or the selectors are wrong.', seen);
    if (!items.length) throw changed('no_items', `Nothing on page ${pageId} matches each${pass.hidden ? ` that is shown (${pass.hidden} hidden)` : ''}.`, `${pass.unasked ? `${pass.unasked} Otherwise the` : 'The'} page is made differently, has not finished loading, or has no items to list. Take a snapshot to see which.`, seen);
    const gone = Object.entries(spec.fields).filter(([name, { optional }]) => !optional && items.every(item => item.values[name] === null)).map(([name]) => name);
    if (gone.length) throw changed('no_field', `${gone.join(', ')}: in none of the ${items.length} items.`, `The page is made differently, or the selector is wrong; optional: true accepts a field that may be missing everywhere.`, { items: items.length, fields: Object.fromEntries(gone.map(name => [name, items[0].missing?.[name]])) });
    const moved = spec.layout ? layoutChanges(spec, spec.layout, layout) : [];
    if (moved.length) throw changed('other_place', `${moved.join(', ')}: there is a value, but of another kind or from another place than when that layout was given.`, `Check the selectors, then leave layout out once to get the new one.`, { items: items.length, fields: moved, sample: Object.fromEntries(moved.map(name => [name, items[0].values[name]])) });
    return layout;
  }

  /** Scrolls whatever holds the last item, towards it. `arrived`: the scroll went past it, so something new could show. */
  private async scroll(pageId: number, page: Page, last: SeenItem | undefined): Promise<{ moved: boolean; arrived: boolean }> {
    const where = last && this.s.refFrames.get(pageId)?.get(last.ref) || page;
    const { height, below } = await domRead(evalInRefWorld<{ height: number; below: number }>(where, scrollerOf(last?.ref), this.s.timeout()), this.s.timeout()).catch(() => ({ height: 400, below: 0 }));
    const dy = Math.round(Math.min(Math.max(height * SCROLL_SHARE, below), height * MOST_SCREENS));
    const reply = await this.deps.act({ page: pageId, kind: 'scroll', dy, changes: false, ...(last ? { ref: last.ref } : {}) }) as { scrolled?: { dy: number } } | undefined;
    return { moved: Boolean(reply?.scrolled?.dy), arrived: dy >= below };
  }

  /** Looks until there is something new or the time for it is over. */
  private async more(pageId: number, page: Page, spec: ExtractSpec, list: ItemList, url: string, moved: boolean, arrived: boolean): Promise<'moved' | { pass: Seen; added: number }> {
    const start = Date.now();
    for (;;) {
      if (page.url().split('#')[0] !== url.split('#')[0]) return 'moved';
      const pass = await this.look(pageId, page, spec), added = list.add(pass.items);
      // On the way to the last item nothing new is expected.
      if (added || moved && !arrived || Date.now() - start >= MORE_MS) return { pass, added };
      await page.waitForTimeout(LOOK_MS);
    }
  }

  private countMissing(items: readonly ExtractItem[]): Record<string, number> {
    const count: Record<string, number> = {};
    for (const { missing } of items) for (const name of Object.keys(missing ?? {})) count[name] = (count[name] ?? 0) + 1;
    return count;
  }
}
