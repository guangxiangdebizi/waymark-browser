import type { Frame, Page } from 'playwright-core';
import type { RuntimeState } from '../session/RuntimeState.js';
import type { ExtractPart, ExtractPass, PassItem } from './extractScript.js';
import { agree, fillIn, type ExtractItem, type ExtractSpec } from './extractSpec.js';
import type { Look } from './scrollScripts.js';
import { scrollersWhenThere, Walk, type Scroller, type WalkEnd, type WalkLimits } from './walkThrough.js';
import { Weave, type Unit } from './weave.js';
import { nearOf } from './wholeText.js';

/** One look at the items: in which document it found them. */
/** `unasked`: nothing was found, and what is said of the frames that did not answer. */
export interface Pass extends ExtractPass { frame?: number; url: string; unasked?: string }
export interface ItemReader {
  /** One pass over the items of a document, or of a part of it. */
  read(where: Page | Frame, frame: number | undefined, part: ExtractPart): Promise<Pass>;
  /** The items of the page as it is, in the document or a frame. */
  first(): Promise<Pass>;
  /** The layout, or an error when the page is made differently. */
  check(pass: Pass, items: readonly ExtractItem[]): string;
}

/** Below each other and in the wrong order, as a list leaves its items that gives its elements to others: then their places count. */
function inPlace(items: PassItem[]): PassItem[] {
  const wrong = items.some((item, i) => { const a = items[i - 1]?.place, b = item.place!; return a && b.y < a.y - 1 && b.x < a.x + a.w && a.x < b.x + b.w; });
  return wrong ? items.slice().sort((a, b) => Math.abs(a.place!.y - b.place!.y) > 1 ? a.place!.y - b.place!.y : a.place!.x - b.place!.x) : items;
}

/** The items of a list gathered on the way through it, each once, equal ones as often as they are there (#269). */
export class WholeItems {
  /** What is there when nothing on the page scrolls. */
  still?: Pass;
  private readonly weave = new Weave<PassItem>((before, now) => { if (!agree(before, now)) return now; fillIn(before, now); return { ...before, ref: now.ref, from: { ...before.from, ...now.from } }; });
  /** The item each element was last seen with, and the elements that have had several. */
  private readonly shownBy = new Map<string, string>();
  private readonly reused = new Set<string>();
  /** Fields that say something else for the same item when other columns are in view. */
  private readonly cut = new Set<string>();

  constructor(private readonly s: RuntimeState, private readonly pageId: number, private readonly page: Page, private readonly spec: ExtractSpec, private readonly reader: ItemReader) {}

  async gather(limits: WalkLimits, given: Pass) {
    const { whole } = this.spec, named = whole && whole !== true ? nearOf(whole) : undefined;
    let first = given;
    // The items show what has to be scrolled, once there are some.
    if (!first.items.length) { await scrollersWhenThere(this.s, this.pageId, this.page, named, limits.endsAt); first = await this.reader.first(); }
    const near = named ?? (first.items.length ? { ref: first.items[0].ref, outwards: true } : undefined);
    const [scroller] = await scrollersWhenThere(this.s, this.pageId, this.page, near, limits.endsAt);
    if (!scroller) { this.still = await this.reader.first(); return undefined; }
    const walk = new Walk(this.s, this.pageId, this.page, scroller, limits);
    let band: PassItem[] = [], layout: string | undefined, last = first, elsewhere = 0;
    const stopped = await walk.through({
      at: async look => {
        last = await this.pass(scroller, look);
        elsewhere = Math.max(elsewhere, last.elsewhere);
        band = this.beside(band, last.items);
      },
      band: () => {
        const items = inPlace(band);
        band = [];
        if (items.length) layout ??= this.reader.check(last, items);
        const added = this.weave.add(items.map(item => this.unit(item)));
        return { added, enough: this.found().length > this.spec.maxItems };
      }
    });
    const { items, duplicates } = await this.done(scroller, stopped), cut = [...this.cut];
    const note = cut.length ? `${cut.join(', ')}: what this says depends on the columns in view, and only the first ones are in it. Take single cells, for example {"column": "Total"}.` : undefined;
    return { items, duplicates, elsewhere, layout: layout ?? this.reader.check(last, items), stopped, scrolls: walk.scrolls, several: this.several(), whole: stopped === 'end' && !this.weave.breaks && !note, ...(note ? { note } : {}) };
  }

  private pass(scroller: Scroller, look?: Look): Promise<Pass> {
    return this.reader.read(scroller.where, scroller.frame, { ref: scroller.ref, ...(look ? { from: look.at.y - look.view.h } : {}) });
  }

  /** What a look farther to the right adds: values whose columns were not there, and items that were not. */
  private beside(band: PassItem[], items: PassItem[]): PassItem[] {
    if (!band.length) return items.slice();
    const known = new Map(band.map(item => [item.ref, item]));
    for (const item of items) {
      const same = known.get(item.ref);
      if (!same) { band.push(item); continue; }
      for (const name of Object.keys(same.values)) if (!agree({ ...same, values: { [name]: same.values[name] } }, item)) this.cut.add(name);
      fillIn(same, item);
    }
    return band;
  }

  private unit(item: PassItem): Unit<PassItem> {
    const said = this.nameOf(item), before = this.shownBy.get(item.ref);
    if (before !== undefined && before !== said) this.reused.add(item.ref);
    this.shownBy.set(item.ref, said);
    return { key: said, x: item.place!.x, y: item.place!.y, top: item.place!.top, data: item };
  }
  private nameOf({ values }: ExtractItem): string { const { key } = this.spec; return JSON.stringify(key !== undefined && values[key] !== null ? values[key] : values); }

  /** With a key, an item that comes again anywhere is the same one. */
  private found(): PassItem[] {
    if (!this.spec.key) return this.weave.units;
    const met = new Set<string>();
    return this.weave.units.filter(item => { const name = this.nameOf(item), known = met.has(name); met.add(name); return !known; });
  }

  private several(): Record<string, number> {
    const count: Record<string, number> = {};
    for (const { several } of this.found()) for (const name of several ?? []) count[name] = (count[name] ?? 0) + 1;
    return count;
  }

  /** Where the list gives its elements to other items, only those on the page now keep their refs: any other ref would name the wrong one. */
  private async done(scroller: Scroller, stopped: WalkEnd): Promise<{ items: ExtractItem[]; duplicates: number }> {
    const all = this.found(), items = all.slice(0, this.spec.maxItems);
    let here: Map<string, PassItem> | undefined;
    if (this.reused.size && stopped !== 'moved') {
      const now = await this.pass(scroller).catch(() => undefined);
      // Equal items cannot be told apart here, so none of them gets a ref.
      here = new Map(now?.items.map(item => [this.nameOf(item), item]));
      const seen = new Map<string, number>();
      for (const item of all) seen.set(this.nameOf(item), (seen.get(this.nameOf(item)) ?? 0) + 1);
      for (const [name, times] of seen) if (times > 1) here.delete(name);
    }
    return {
      duplicates: this.weave.length - all.length,
      items: items.map(({ place: _place, several: _several, ref, from, ...item }) => {
        const now = here?.get(this.nameOf({ from, ...item }));
        return here ? now ? { ref: now.ref, ...item, from: now.from } : { ...item, from: {} } : { ref, ...item, from };
      })
    };
  }
}
