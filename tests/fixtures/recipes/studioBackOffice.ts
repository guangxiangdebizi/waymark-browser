import { WaymarkError } from '../../../src/errors.js';
import type { TargetWay } from '../../../src/core/plaza/sitePack.js';
import type { ActKind, ElementState, RecipeDriver, RecipePage, RowsRead, RowsSpec } from '../../../src/ecosystem/recipes/driver.js';

/**
 * An offline creator back office for the #94 acceptance tests. It keeps its state like a real server does, outside
 * Waymark, so a test can kill Waymark (stop its journal and throw) at any request and start it again. It reproduces the
 * page behaviour that broke the hand-driven runs of 2026-12-17:
 *   1. the profile's browser is reclaimed when idle (unless the profile is held);
 *   2. the declaration dialog has no role=dialog;
 *   3. the radio's text is covered by its own label, so clicking the text times out;
 *   4./5. "add chapter" is disabled while the playhead sits on an existing chapter;
 *   and the platform writes its own chapter text, which a read-back has to catch.
 */

export const ORIGIN = 'https://studio.example';

interface Draft {
  id: number; file: string; title: string; intro: string; tags: string[]; collection: string; covers: string[];
  declaration: string; chapters: Array<{ at: number; title: string }>; playhead: number; published: boolean; moderation?: string;
}
interface Element { role?: string; name?: string; label?: string; text?: string; selector?: string; value?: string; enabled?: boolean; checked?: boolean; covered?: boolean;
  act?: (kind: ActKind | 'upload', value?: string, files?: string[]) => void }

export class Killed extends Error {}

export class StudioBackOffice {
  drafts: Draft[] = [];
  uploads = 0;
  publishes = 0;
  /** Every request that changes something, in order. */
  log: string[] = [];
  /** Kill Waymark at the n-th change: before the server applies it, or after it did and before Waymark heard. */
  killAt?: { n: number; when: 'before' | 'after'; onKill: () => void };
  private dialogOpen = false;
  private pendingTag = '';
  /** Tabs by profile; a profile nobody holds loses its browser when the back office is idle. */
  readonly tabs = new Map<string, { url: string; closed: boolean }>();
  readonly holds = new Map<string, number>();

  draft(id: number): Draft { const found = this.drafts.find(item => item.id === id); if (!found) throw new Error(`no draft ${id}`); return found; }

  /** What happens between two phases when nobody holds the profile: its browser is closed as idle. */
  reclaimIdle(): void { for (const [profile, tab] of this.tabs) if (!this.holds.get(profile)) tab.closed = true; }

  change(what: string, apply: () => void): void {
    const n = this.log.length + 1, kill = this.killAt?.n === n ? this.killAt : undefined;
    if (kill?.when === 'before') { kill.onKill(); throw new Killed(`killed before ${what}`); }
    apply();
    this.log.push(what);
    if (kill?.when === 'after') { kill.onKill(); throw new Killed(`killed after ${what}`); }
  }

  elements(url: string): Element[] {
    const path = new URL(url).pathname;
    if (path === '/manage') return this.drafts.filter(item => item.published).flatMap(item => [{ role: 'link', name: item.title, text: item.title, selector: '.published' }, { role: 'status', name: item.title, text: item.moderation ?? 'reviewing' }]);
    if (path === '/drafts') return this.drafts.filter(item => !item.published).map(item => ({ role: 'link', name: item.file, text: item.file, act: () => this.go(`${ORIGIN}/draft/${item.id}`) }));
    if (path === '/upload') return [{ role: 'button', name: '上传视频', selector: 'input[type=file]', act: (_kind, _value, files) => this.upload(files ?? []) }];
    const match = /^\/draft\/(\d+)$/.exec(path);
    return match ? this.draftElements(this.draft(Number(match[1]))) : [];
  }

  private draftElements(d: Draft): Element[] {
    const onChapter = d.chapters.some(item => item.at === d.playhead);
    const set = (field: 'title' | 'intro') => (_kind: string, value?: string) => this.change(`${field} ${value}`, () => { d[field] = value ?? ''; });
    const list: Element[] = [
      { text: '上传完成' },
      { role: 'textbox', name: '标题', value: d.title, act: set('title') },
      { role: 'textbox', name: '简介', value: d.intro, act: set('intro') },
      { role: 'combobox', name: '话题', value: this.pendingTag, act: (kind, value) => { if (kind === 'type' || kind === 'fill') this.pendingTag = value ?? ''; if (kind === 'press' && value === 'Enter' && this.pendingTag) { const tag = this.pendingTag; this.pendingTag = ''; this.change(`tag ${tag}`, () => { if (!d.tags.includes(tag)) d.tags.push(tag); }); } } },
      ...d.tags.map(tag => ({ selector: '.tag', text: `#${tag}` })),
      { selector: '.tags', text: d.tags.join(' ') },
      { role: 'combobox', name: '合集', value: d.collection, act: (_kind, value) => this.change(`collection ${value}`, () => { d.collection = value ?? ''; }) },
      { role: 'button', name: '上传横封面', act: (_kind, _value, files) => this.change(`cover h ${files}`, () => { d.covers[0] = String(files?.[0]); }) },
      { role: 'button', name: '上传竖封面', act: (_kind, _value, files) => this.change(`cover v ${files}`, () => { d.covers[1] = String(files?.[0]); }) },
      { selector: '.covers', text: String(d.covers.filter(Boolean).length) },
      { role: 'button', name: '添加声明', act: () => { this.dialogOpen = true; } },
      { selector: '.decl-status', text: d.declaration || '未声明' },
      { role: 'spinbutton', name: '播放位置', value: String(d.playhead), act: (_kind, value) => { d.playhead = Number(value); } },
      { role: 'button', name: '添加章节', enabled: !onChapter, act: () => this.change(`chapter ${d.playhead}`, () => { d.chapters.push({ at: d.playhead, title: '自动生成：精彩片段' }); }) },
      ...d.chapters.map(chapter => ({ role: 'textbox', name: `章节 ${chapter.at}`, value: chapter.title, act: (_kind: string, value?: string) => this.change(`chapter title ${chapter.at}`, () => { chapter.title = value ?? ''; }) })),
      { selector: '.chapters', text: d.chapters.map(item => item.title).join(' / ') },
      { role: 'button', name: '发布', act: () => this.publish(d) }
    ];
    // 2: the dialog is a plain div, without role=dialog. 3: the radio's text is covered by its own <label>.
    if (this.dialogOpen) list.push({ selector: '.decl-modal', text: '作者声明' }, { role: 'radio', name: '内容由 AI 生成', checked: d.declaration === '内容由 AI 生成', act: () => this.change('declaration', () => { d.declaration = '内容由 AI 生成'; }) },
      { text: '内容由 AI 生成', covered: true }, { role: 'button', name: '确定', act: () => { this.dialogOpen = false; } });
    return list;
  }

  private upload(files: string[]): void {
    const file = String(files[0]).split('/').pop()!;
    let id = 0;
    this.change(`upload ${file}`, () => { this.uploads++; id = this.drafts.length + 1; this.drafts.push({ id, file, title: file, intro: '', tags: [], collection: '', covers: [], declaration: '', chapters: [], playhead: 0, published: false }); });
    this.go(`${ORIGIN}/draft/${id}`);
  }

  private publish(d: Draft): void {
    this.change(`publish ${d.id}`, () => { this.publishes++; d.published = true; d.moderation = 'approved'; });
    this.go(`${ORIGIN}/manage`);
  }

  private go(url: string): void { for (const tab of this.tabs.values()) if (!tab.closed) tab.url = url; }

  driver(options: { lease?: boolean } = {}): RecipeDriver {
    return {
      hold: profile => {
        if (options.lease === false) return () => undefined;
        this.holds.set(profile, (this.holds.get(profile) ?? 0) + 1);
        return () => this.holds.set(profile, (this.holds.get(profile) ?? 1) - 1);
      },
      open: async profile => {
        let tab = this.tabs.get(profile);
        if (!tab || tab.closed) this.tabs.set(profile, tab = { url: 'about:blank', closed: false });
        return new StudioPage(this, tab);
      }
    };
  }
}

/** Finds an element as the act primitive would: by role and accessible name, by label, by visible text, or by selector. */
function find(elements: Element[], way: TargetWay): Element[] {
  return elements.filter(item => (!way.role || item.role === way.role) && (!(way.name ?? way.label) || item.name === (way.name ?? way.label))
    && (!way.text || item.text === way.text) && (!way.selector || item.selector === way.selector) && Boolean(way.role || way.name || way.label || way.text || way.selector));
}

class StudioPage implements RecipePage {
  constructor(private readonly office: StudioBackOffice, private readonly tab: { url: string; closed: boolean }) {}

  private alive(): void {
    // 1: the browser was closed as idle between two steps; the next step finds none.
    if (this.tab.closed) throw new WaymarkError('PAGE_CLOSED', 'The tab is gone: the profile\'s browser was closed as idle.', { reason: 'BROWSER_RECLAIMED' });
  }

  async url() { this.alive(); return this.tab.url; }

  async navigate(url: string) {
    this.alive();
    this.tab.url = url;
    return { url, status: 200 };
  }

  async act(kind: ActKind, way: TargetWay | undefined, value: string | undefined) {
    this.alive();
    const element = way ? find(this.office.elements(this.tab.url), way)[0] : this.office.elements(this.tab.url).find(item => item.role === 'combobox');
    if (!element) throw new WaymarkError('TARGET_NOT_FOUND', `No element for ${JSON.stringify(way)}.`);
    // As Playwright's actionability checks: a covered or disabled element is waited for until the timeout.
    if (element.covered) throw new WaymarkError('TIMEOUT', `${JSON.stringify(way)} is covered by another element (<label>); the click timed out.`);
    if (element.enabled === false) throw new WaymarkError('TIMEOUT', `${JSON.stringify(way)} is disabled; the click timed out.`);
    element.act?.(kind, value);
  }

  async upload(way: TargetWay, files: string[]) {
    this.alive();
    const element = find(this.office.elements(this.tab.url), way)[0];
    if (!element) throw new WaymarkError('TARGET_NOT_FOUND', `No file input for ${JSON.stringify(way)}.`);
    element.act?.('upload', undefined, files);
  }

  async probe(way: TargetWay): Promise<ElementState> {
    this.alive();
    const element = find(this.office.elements(this.tab.url), way)[0];
    return element ? { found: true, visible: true, enabled: element.enabled !== false, checked: element.checked, text: element.text ?? element.name, value: element.value } : { found: false };
  }

  async readRows(_url: string, _spec: RowsSpec): Promise<RowsRead> { throw new Error('the back office has no lists'); }
  async screenshot() { return Buffer.from(`png of ${this.tab.url}`); }
}
