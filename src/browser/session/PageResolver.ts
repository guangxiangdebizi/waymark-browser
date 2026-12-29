import { currentActor, type Actor } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import { WaymarkError } from '../../errors.js';
import { keyboardFollowsFocus } from '../input/phoneKeyboard.js';
import { closedByCaller, closedMessage, missingPageError, parsePageRef, publicReason, replacedNote, type PageRef } from '../PageRef.js';
import { usedByAnother } from '../hygiene/temporaryTabs.js';
import { assertAgentOffCockpit } from './cockpitGuard.js';
import { assertPageAccess, visibleIds } from './pageAccess.js';
import { refreshTabTitles } from './TabTitles.js';
import { touchTask } from './tabDirtyProbe.js';
import type { ResolvedPage, RuntimeState } from './RuntimeState.js';

/** #374: why a call without a page has no answer although the session has tabs. */
export const SEVERAL_PROGRAMS = 'No page given, and several programs are using this session at the same time: the tab it used last was chosen by another one that is still running. Each of them can have a session of its own (--session NAME or WAYMARK_SESSION).';

export class PageResolver {
  constructor(private readonly s: RuntimeState) {}

  async enter(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options: { url?: string } = {}): Promise<ResolvedPage> {
    await this.s.lifecycleCheck?.();
    await this.s.ops.launch();
    this.s.assertNotPaused();
    const target = await this.resolvePage(pageRef, intent, options);
    if (intent !== 'read') {
      this.s.writeGuard(target.id);
      this.s.assertAllowed(target.id);
    }
    if (intent === 'write') assertAgentOffCockpit(this.s.config, this.s.lazyTabs.get(target.id)?.url ?? this.s.page(target.id).url());
    const actor = currentActor();
    if (actor) actor.pageUsed = target.id;
    const entry = this.s.tabOwnership.get(target.id);
    if (entry) {
      entry.lastUsed = Date.now();
      usedByAnother(this.s, target.id, actor);
      if (entry.taskId && entry.taskId !== actor?.taskId) touchTask(this.s.tasks, entry.taskId);
    }
    await this.s.ops.materializeLazyTab(target.id, intent);
    await this.s.ops.fitViewport(this.s.page(target.id));
    await this.keyboard(target.id);
    return target;
  }

  /** A page may have moved the focus since the last call. While a person has the tab, the keyboard is theirs. */
  private async keyboard(id: number): Promise<void> {
    try { this.s.writeGuard(id); } catch { return; }
    await keyboardFollowsFocus(this.s.page(id));
  }

  async resolvePage(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate', options: { url?: string } = {}): Promise<ResolvedPage> {
    const parsed = parsePageRef(pageRef);
    const actor = currentActor();
    const key = this.s.keyOf(actor);
    // Before a parked tab is brought back or a closed one is described.
    if (parsed.kind === 'id') await assertPageAccess(this.s, parsed.id);
    if (this.s.parked.size) await this.s.ops.unpark?.(parsed.kind === 'id' ? parsed.id : key ? (parsed.kind === 'opened' ? this.s.lastOpened.get(key) : this.s.focus.meant(key).page) : undefined);
    let resolved: ResolvedPage | undefined;
    if (parsed.kind === 'id') {
      if (!this.s.alive(parsed.id)) {
        const tomb = this.s.tombstones.get(parsed.id);
        if (!tomb) throw this.missingPage(parsed.id);
        if (intent !== 'navigate' || !options.url || !actor?.session || tomb.openedBy?.session !== actor.session || closedByCaller(tomb, key)) throw await this.closedError(parsed.id);
        resolved = await this.openForCaller('navigate', tomb.profile);
        resolved.note = replacedNote(tomb, parsed.id, resolved.id);
      } else resolved = { id: parsed.id, from: 'explicit' };
    } else if (parsed.kind === 'active') {
      if (!this.s.alive(this.s.activePage)) throw await this.pageRequired(intent, 'No tab is shown in the window right now.');
      resolved = { id: this.s.activePage, from: 'active' };
    } else if (parsed.kind === 'opened') {
      const id = key ? this.s.lastOpened.get(key) : undefined;
      if (id === undefined) throw await this.pageRequired(intent, 'No step of this session has opened a tab yet, so page "opened" names nothing.');
      if (!this.s.alive(id)) throw await this.closedError(id);
      resolved = { id, from: 'opened' };
    } else if (parsed.kind === 'url') {
      const fragment = parsed.fragment.toLowerCase();
      const matches = this.s.tabsOf(actor).filter(id => (this.s.lazyTabs.get(id)?.url ?? this.s.pages.get(id)!.url()).toLowerCase().includes(fragment));
      if (matches.length === 1) resolved = { id: matches[0], from: 'url' };
      else if (!matches.length) throw await this.pageRequired(intent, `No tab this session opened has an address containing ${JSON.stringify(parsed.fragment)}.`);
      else throw new WaymarkError('AMBIGUOUS_PAGE', `${matches.length} tabs this session opened have an address containing ${JSON.stringify(parsed.fragment)}; pass the tab id.`, { candidates: await this.brief(matches, actor) });
    } else {
      resolved = await this.resolveDefault(key, actor, intent, options);
    }
    if (parsed.kind !== 'id') await assertPageAccess(this.s, resolved.id);
    if (key && resolved.from !== 'active' && (!actor?.taskId || this.s.tabOwnership.get(resolved.id)?.taskId === actor.taskId)) this.s.focus.set(key, resolved.id);
    return resolved;
  }

  private async resolveDefault(key: string | undefined, actor: Actor | undefined, intent: 'read' | 'write' | 'navigate', options: { url?: string }): Promise<ResolvedPage> {
    const { page: focus, others } = key ? this.s.focus.meant(key) : {};
    if (others) throw await this.pageRequired(intent, SEVERAL_PROGRAMS);
    if (focus !== undefined) {
      if (this.s.alive(focus)) return { id: focus, from: 'session' };
      this.s.focus.forget(focus, key!);
      const tomb = this.s.tombstones.get(focus);
      if (!closedByCaller(tomb, key)) {
        if (intent === 'navigate' && options.url) {
          const opened = await this.openForCaller('navigate', tomb?.profile);
          opened.note = replacedNote(tomb, focus, opened.id);
          return opened;
        }
        throw await this.closedError(focus);
      }
    }
    const mine = this.s.tabsOf(actor);
    if (mine.length === 1) return { id: mine[0], from: 'only-tab' };
    if (intent === 'read' && this.s.alive(this.s.activePage)) return { id: this.s.activePage, from: 'active' };
    if (intent === 'navigate' && options.url) return await this.openForCaller('navigate');
    throw await this.pageRequired(intent);
  }

  async openForCaller(via: string, profile?: string): Promise<ResolvedPage> {
    await this.s.lifecycleCheck?.();
    const created = await this.s.ops.newPage('about:blank', profile);
    const actor = currentActor();
    this.s.ownTab(created.id, actor);
    this.rememberOpened(created.id, actor);
    this.s.audit.record({ pageId: created.id, action: 'tabs.new', target: { via }, after: { url: created.url, title: created.title }, status: 'success' });
    try { await this.s.tabOpenedHook?.(created.id, actor, this.s.page(created.id)); } catch { /* badge only */ }
    return { id: created.id, from: 'new-tab' };
  }

  rememberOpened(id: number, actor: Actor | undefined): void {
    const key = this.s.keyOf(actor);
    if (key) this.s.lastOpened.set(key, id);
  }

  private async brief(ids: number[], actor: Actor | undefined): Promise<Array<{ id: number; title: string; url: string; active?: true; yours?: true }>> {
    ids = visibleIds(this.s, ids);
    await refreshTabTitles(this.s, ids);
    const mine = new Set(this.s.tabsOf(actor));
    return ids.flatMap(id => {
      const page = this.s.pages.get(id);
      if (!page || page.isClosed()) return [];
      const lazy = this.s.lazyTabs.get(id);
      const title = lazy?.title ?? this.s.titles.get(id) ?? '';
      return [{ id, title, url: redactUrl(lazy?.url ?? page.url()), ...(id === this.s.activePage ? { active: true as const } : {}), ...(mine.has(id) ? { yours: true as const } : {}) }];
    });
  }

  private async pageRequired(intent: 'read' | 'write' | 'navigate', why?: string): Promise<WaymarkError> {
    const actor = currentActor();
    const tabs = await this.brief([...this.s.pages.keys()], actor);
    const reason = why ?? (intent === 'read'
      ? 'No page given and no tab to read: this session has no current tab and no tab is shown in the window.'
      : 'No page given, and this session has no tab of its own to act in. Waymark acts without an explicit page only in a tab this session opened or used, never in a tab a person may be using.');
    return new WaymarkError('PAGE_REQUIRED', `${reason} Pass page with one of the tab ids listed in tabs, or open one: navigate {"url": "https://..."}.`, { tabs, example: { page: tabs[0]?.id ?? 1 } });
  }

  private async closedError(id: number): Promise<WaymarkError> {
    const tomb = this.s.tombstones.get(id);
    if (!tomb) return this.missingPage(id);
    const actor = currentActor();
    const key = this.s.keyOf(actor);
    if (key) {
      const queue = this.s.notices.get(key)?.filter(notice => notice.page !== id);
      if (queue?.length) this.s.notices.set(key, queue); else this.s.notices.delete(key);
    }
    const yourTabs = await this.brief(this.s.tabsOf(actor), actor);
    const activeTab = this.s.alive(this.s.activePage) ? (await this.brief([this.s.activePage], actor))[0] : undefined;
    const hints = [tomb.lastUrl ? `Reopen it with navigate {"url": ${JSON.stringify(tomb.lastUrl)}} (opens a new tab)` : 'Open a tab with navigate {"url": "..."}'];
    if (yourTabs.length) hints.push(`or pass page ${yourTabs[0].id} (${yourTabs.length === 1 ? 'your other tab' : 'one of your tabs'})`);
    return new WaymarkError('PAGE_CLOSED', closedMessage(tomb), {
      page: id, closedBy: publicReason(tomb.closedBy), closedAt: tomb.closedAt, lastUrl: tomb.lastUrl, lastTitle: tomb.lastTitle,
      yourTabs, activeTab, hint: hints.join(', ') + '.'
    });
  }

  missingPage(id: number): WaymarkError {
    const page = this.s.pages.get(id);
    const closing = page?.isClosed() ? { url: redactUrl(page.url()), reason: this.s.pendingClose.get(id) ?? { kind: 'unknown' as const } } : undefined;
    return missingPageError(id, this.s.tombstones.get(id), closing, visibleIds(this.s, [...this.s.pages.keys()].filter(other => this.s.alive(other))));
  }
}
