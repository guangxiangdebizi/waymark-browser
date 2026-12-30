import type { Page } from 'playwright-core';
import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import type { TabOwnership } from '../../core/taskPorts.js';
import type { AppConfig } from '../../types.js';
import { host, type FrontAnswer, type HostPlatform } from '../../platform.js';
import { browserPidOf } from '../engine/ownedProcess.js';
import { bounded } from '../runtimeHelpers.js';

/** One answer serves everybody who asks at about the same time: a run that closes ten tabs asks once. */
const SAME_MS = 1000;
const TITLE_MS = 1000;

/** The part of RuntimeState that says which tabs there are and whose. */
export interface WindowTabs {
  readonly config: AppConfig;
  readonly pages: ReadonlyMap<number, Page>;
  readonly tabOwnership: Map<number, TabOwnership>;
  readonly audit: Pick<AuditLog, 'record'>;
  onTaskTabChange?(pageId: number, action: 'updated'): void;
  readonly ops: { persistWorkspace(): void };
}
interface Tab { id: number; page: Page; pid: number }
/** `tabs`: what the window in front may be showing; `sure`: it is that one. */
interface Front { said: FrontAnswer; inputAt: number; tabs: ReadonlySet<number>; sure: boolean }

/**
 * Whether a person is at a tab in the window of Chrome, Edge or Chromium (#489). What they do there with their own mouse
 * reaches no part of Waymark, and nothing may be put into the page to learn it: the site could see that. So the system is
 * asked, right before something is closed or taken over: whose window is in front, and since when has nobody used the
 * mouse or the keyboard. A tab somebody was at is theirs from then on.
 */
export class PersonWindow {
  private readonly shownAt = new WeakMap<Page, number>();
  private last?: { at: number; pids: string; answer: Promise<Front> };
  /** Where the system has no answer there is none, and everything else that protects a tab goes on. */
  private unsaid = false;

  constructor(private readonly s: WindowTabs, private readonly ask: HostPlatform['inFront'] = pids => host.inFront(pids)) {}

  /** The tab came to be, or Waymark brought it to the front: what a person did before that was not meant for it. */
  shown(page: Page): void { this.shownAt.set(page, Date.now()); }

  /** Those of `ids` that a person is at. When the system is asked and does not answer in time, that can be any of them. */
  async at(ids: Iterable<number>): Promise<ReadonlySet<number>> {
    const open = this.windowTabs(), asked = new Set(ids), wanted = open.filter(({ id }) => asked.has(id));
    if (this.unsaid || this.s.config.browser.headless || !wanted.length) return new Set();
    const { said, inputAt, tabs, sure } = await this.inFront(open);
    if (!said) return new Set(wanted.map(({ id }) => id));
    if (said === 'unsaid') this.unsaid = true;
    const near = wanted.filter(({ id, page }) => tabs.has(id) && (this.shownAt.get(page) ?? 0) < inputAt).map(({ id }) => id);
    if (sure) for (const id of near) this.isTheirs(id);
    return new Set(near);
  }

  private windowTabs(): Tab[] {
    return [...this.s.pages].flatMap(([id, page]) => { const context = page.isClosed() ? undefined : page.context?.(), pid = context && browserPidOf(context); return pid ? [{ id, page, pid }] : []; });
  }

  private async inFront(open: Tab[]): Promise<Front> {
    const pids = [...new Set(open.map(({ pid }) => pid))].sort((a, b) => a - b), key = pids.join();
    if (!this.last || this.last.pids !== key || Date.now() - this.last.at > SAME_MS) {
      const answer = this.look(open, pids).finally(() => { if (this.last?.answer === answer) this.last.at = Date.now(); });
      this.last = { at: Infinity, pids: key, answer };
    }
    return await this.last.answer;
  }

  /** A window is named after the tab it shows. Without a name that fits, it can be any tab of that browser. */
  private async look(open: Tab[], pids: number[]): Promise<Front> {
    const said = await this.ask(pids).catch(() => undefined);
    if (!said || typeof said === 'string') return { said, inputAt: 0, tabs: new Set(), sure: false };
    const { pid, title, idleMs } = said, inputAt = Date.now() - idleMs, its = open.filter(tab => tab.pid === pid);
    const names = title && its.length > 1 ? await Promise.all(its.map(async ({ id, page }) => ({ id, name: await bounded(page.title(), TITLE_MS).catch(() => '') || page.url().replace(/^\w+:\/\//, '') }))) : [];
    const fits = names.filter(({ name }) => name && title!.startsWith(name)), longest = Math.max(...fits.map(({ name }) => name.length));
    const shown = fits.length ? fits.filter(({ name }) => name.length === longest) : its;
    return { said, inputAt, tabs: new Set(shown.map(({ id }) => id)), sure: fits.length > 0 || its.length === 1 };
  }

  /** What the person did since the tab was put there makes it theirs, as a click in Waymark's own window does. */
  private isTheirs(id: number): void {
    const tab = this.s.tabOwnership.get(id) ?? { lastUsed: Date.now() };
    if (tab.touched) return;
    tab.touched = true;
    this.s.tabOwnership.set(id, tab);
    this.s.audit.record({ actor: SYSTEM_ACTOR, action: 'system/reconcile', status: 'info', pageId: id, detail: { stage: 'person_at_window' } });
    this.s.onTaskTabChange?.(id, 'updated');
    this.s.ops.persistWorkspace();
  }
}

/** A person is at this tab, or may be. */
export const personAt = async (s: { person?: PersonWindow }, id: number): Promise<boolean> => Boolean((await s.person?.at([id]))?.has(id));
