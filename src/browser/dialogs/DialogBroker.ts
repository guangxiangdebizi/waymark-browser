import type { BrowserContext, Dialog, Page } from 'playwright-core';
import { LOCAL_UI_ACTOR, SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import { WaymarkError } from '../../errors.js';
import { agentAway, type TabUse } from '../idle/agentPresence.js';
import { shellIdForTarget } from '../TabEvents.js';
import { UNATTENDED_ANSWER, type DialogAnswer, type DialogKind, type DialogNotice, type DialogPlace, type DialogSurface, type DialogWish } from './dialogTypes.js';

/** The part of RuntimeState the broker reads. */
export interface DialogTabs extends TabUse {
  readonly audit: AuditLog;
  readonly ids: WeakMap<Page, number>;
  readonly shellIds: Map<number, number>;
  readonly busyPages: Set<number>;
  readonly waiting: Set<number>;
  readonly takeover: Set<string>;
  readonly tabTakeovers: Pick<ReadonlySet<number>, 'has'>;
  readonly externalEngines: { has(page: Page): boolean };
  readonly driver?: { dialogs?: DialogSurface };
  paused: boolean;
  targetIdOf(page: Page): Promise<string | undefined>;
}

const MESSAGE_LIMIT = 200;
/** An agent's next result lists the latest few; the ledger has them all. */
const NOTICE_LIMIT = 5;
/** Dialogs per tab and origin in a minute that get their own ledger line; the rest are counted into one line. */
const FLOOD_LIMIT = 60;
const FLOOD_WINDOW_MS = 60_000;
/** Each dialog of a flood is answered this much later, so a page asking in a tight loop cannot busy the whole app. */
const FLOOD_DELAY_MS = 250;
/** From the third question within a minute the person is offered to silence the page. */
const REPEATED_FROM = 3;

interface Origin { times: number[]; asked: number[]; suppressed: number; muted: boolean; flush?: NodeJS.Timeout }
interface Asking { owner: DialogPlace['owner']; kind: DialogKind; message: string; controller: AbortController }
interface Outcome { answer: DialogNotice['answer']; by: DialogNotice['by']; textLength?: number }

/** The dialogs of one action, from its input until its reply. Leaving a page is not among them: the action may have asked for it. */
export interface ActDialogs {
  /** Resolves at the first one the action had not said how to answer, once that is answered and the page goes on. */
  readonly unexpected: Promise<DialogNotice>;
  /** Those so far, for the action's own reply. */
  tell(): DialogNotice[];
  /** What has not been told by then, and what comes later, goes into the next result. */
  stop(): void;
}
interface Act extends ActDialogs { seen: DialogNotice[]; wish?: DialogWish; surprise(notice: DialogNotice): void }

/**
 * Every page dialog of every engine is answered here (issue #161): alert, confirm, prompt and the question before
 * leaving a page. An agent's or a background tab is answered at once by UNATTENDED_ANSWER; a person at their own tab
 * gets Waymark's prompt and the page gets their answer. Either way the ledger has one entry and the agent's next result
 * says that it happened. DevTools is the only channel an answer takes, so none can reach a later dialog by mistake.
 */
export class DialogBroker {
  private readonly contexts = new WeakSet<BrowserContext>();
  private readonly notices = new Map<number, { recent: DialogNotice[]; dropped: number }>();
  private readonly origins = new Map<string, Origin>();
  private readonly asking = new Map<number, Asking>();
  private readonly open = new WeakMap<Dialog, AbortController>();
  /** Tabs whose page was last kept when it asked before leaving. */
  private readonly kept = new Set<number>();

  private readonly acts = new Map<number, Act>();

  constructor(private readonly s: DialogTabs) {}

  /** The action on this tab hears of the dialogs it opens, and `wish` answers them. */
  during(pageId: number, wish?: DialogWish): ActDialogs {
    let surprise!: Act['surprise'];
    const unexpected = new Promise<DialogNotice>(resolve => { surprise = resolve; });
    const told: DialogNotice[] = [];
    const act: Act = {
      seen: [], wish, unexpected, surprise,
      tell: () => { told.push(...act.seen.splice(0)); return told; },
      stop: () => { if (this.acts.get(pageId) === act) this.acts.delete(pageId); for (const notice of act.seen.splice(0)) this.keep(pageId, notice); }
    };
    this.acts.set(pageId, act);
    return act;
  }

  /** Listen on the page's whole browser context, once: Playwright dismisses by itself what nobody listens for. */
  attach(page: Page): void {
    const context = typeof page.context === 'function' ? page.context() : undefined;
    if (!context || this.contexts.has(context) || typeof context.on !== 'function') return;
    this.contexts.add(context);
    context.on('dialog', dialog => { void this.opened(dialog).catch(() => undefined); });
    // The page went away, or a person used the browser's own box in a visible Chrome window.
    context.on('dialogclosed', dialog => { this.open.get(dialog)?.abort('closed'); });
  }

  /** What happened on a tab since the agent's last result, once. */
  notice(pageId: number): { dialogs?: DialogNotice[]; dialogsDropped?: number } {
    const queue = this.notices.get(pageId);
    this.notices.delete(pageId);
    return queue ? { dialogs: queue.recent, ...(queue.dropped ? { dialogsDropped: queue.dropped } : {}) } : {};
  }

  /**
   * A call is about to use the tab, and a page with an open dialog answers nothing. A question on the person's own tab
   * stays theirs, so the call is refused; on an agent's tab the agent is back and the dialog is answered for it.
   */
  enter(pageId: number): void {
    const asking = this.asking.get(pageId);
    if (!asking) return;
    if (asking.owner === 'user') throw new WaymarkError('HUMAN_TAKEOVER', `The page is asking the user something (${asking.kind}: ${JSON.stringify(asking.message)}). The tab answers again once they have replied.`, { page: pageId, dialog: asking.kind });
    asking.controller.abort('agent');
  }

  forget(pageId: number): void {
    this.asking.get(pageId)?.controller.abort('closed');
    this.notices.delete(pageId);
    this.acts.delete(pageId);
    this.kept.delete(pageId);
    for (const key of this.origins.keys()) if (key.startsWith(`${pageId}|`)) { this.flush(pageId, key); this.origins.delete(key); }
  }

  /** Answers can no longer be delivered: take the prompts down and let the window free the pages. */
  connectionLost(): void {
    for (const asking of this.asking.values()) asking.controller.abort('closed');
    this.s.driver?.dialogs?.release();
  }

  /** The runtime's tab for a native one, for a dialog only the shell can answer (leaving a page, in Electron). */
  pageOfShell(shellId: number): number | undefined {
    for (const [id, native] of this.s.shellIds) if (native === shellId) return id;
    return undefined;
  }

  /**
   * Electron wants to know at once whether a page may be left. 'ask': a person is at the tab, so stay and ask them.
   * An agent's page may go; a person's page in the background stays, as nobody is there to save what would be lost.
   */
  leaving(shellId: number, place: DialogPlace): 'leave' | 'stay' | 'ask' {
    const id = this.pageOfShell(shellId), ask = this.personAt(id, place);
    const leave = !ask && (!this.personal(id, place) || id !== undefined && this.engaged(id));
    if (id !== undefined) { if (leave) this.kept.delete(id); else this.kept.add(id); }
    if (ask) return 'ask';
    this.record(id, 'beforeunload', '', undefined, { answer: leave ? 'accepted' : 'dismissed', by: 'policy' });
    return leave ? 'leave' : 'stay';
  }

  /** What the person said when asked about leaving (see leaving()). */
  left(shellId: number, answer: DialogAnswer | undefined): void {
    const id = this.pageOfShell(shellId);
    if (id !== undefined && answer?.accept) this.kept.delete(id);
    this.record(id, 'beforeunload', '', undefined, { answer: answer?.accept ? 'accepted' : 'dismissed', by: answer ? 'user' : 'policy' });
  }

  private engaged(id: number): boolean { return this.s.busyPages.has(id) || this.s.waiting.has(id); }

  /** Whether a person is at the tab and it is theirs to answer: in front, and no agent acting on it. */
  private personAt(id: number | undefined, place: DialogPlace): boolean {
    return place.foreground && this.personal(id, place) && !(id !== undefined && this.engaged(id));
  }

  /** The person's own tab, one they took over, or an agent's tab they went to themselves (touched) after its agent left. */
  private personal(id: number | undefined, place: DialogPlace): boolean {
    if (place.owner === 'user') return true;
    if (id === undefined) return false;
    const tab = this.s.tabOwnership.get(id);
    return this.s.paused || this.s.tabTakeovers.has(id) || Boolean(tab?.taskId && this.s.takeover.has(tab.taskId)) || Boolean(tab?.touched && agentAway(this.s, id));
  }

  private async opened(dialog: Dialog): Promise<void> {
    const page = dialog.page(), kind = dialog.type() as DialogKind;
    const id = page ? this.s.ids.get(page) : undefined;
    const surface = this.s.driver?.dialogs;
    // Electron answered this one inside its own event, before DevTools heard of it (leaving()). Playwright still has to
    // be told, or it counts the dialog as open and refuses to read the tab: no title, no locators.
    if (kind === 'beforeunload' && surface && page && !this.s.externalEngines.has(page)) {
      await (id !== undefined && this.kept.has(id) ? dialog.dismiss() : dialog.accept()).catch(() => undefined);
      return;
    }
    const closed = new AbortController();
    this.open.set(dialog, closed);
    const shellId = await this.shellIdOf(page, id);
    // One of Waymark's own windows, not a tab: its native box is for the person, and nothing here can tell what it asks.
    if (surface && id === undefined && shellId === undefined) return;
    const place = shellId === undefined ? undefined : surface?.place(shellId);
    const origin = originOf(page), state = this.originState(id, origin);
    const flooded = this.arrived(state) > FLOOD_LIMIT;
    let answer: DialogAnswer | undefined;
    if (surface && place && shellId !== undefined && !state.muted && this.personAt(id, place)) {
      answer = await this.askPerson(surface, shellId, id, dialog, place, state, closed);
      if (answer?.mute) state.muted = true;
    }
    const act = id === undefined || kind === 'beforeunload' || answer ? undefined : this.acts.get(id), wish = act?.wish;
    const accept = answer?.accept ?? (wish ? wish.answer === 'accept' : UNATTENDED_ANSWER[kind]), text = answer?.text ?? (kind === 'prompt' ? wish?.text : undefined);
    if (flooded) await new Promise(resolve => setTimeout(resolve, FLOOD_DELAY_MS));
    const delivered = closed.signal.aborted && closed.signal.reason === 'closed' ? false
      : await (accept ? dialog.accept(text) : dialog.dismiss()).then(() => true, () => false);
    const outcome: Outcome = {
      answer: !delivered ? 'closed' : accept ? 'accepted' : 'dismissed', by: answer ? 'user' : wish ? 'agent' : 'policy',
      ...(accept && text !== undefined ? { textLength: text.length } : {})
    };
    if (flooded) this.suppress(id, origin, state, kind, dialog.message());
    else this.record(id, kind, dialog.message(), origin, outcome, act);
  }

  private async shellIdOf(page: Page | null, id: number | undefined): Promise<number | undefined> {
    const known = id === undefined ? undefined : this.s.shellIds.get(id);
    if (known !== undefined || !page || !this.s.driver?.dialogs) return known;
    const target = await this.s.targetIdOf(page);
    return target ? shellIdForTarget(target) : undefined;
  }

  private async askPerson(surface: DialogSurface, shellId: number, id: number | undefined, dialog: Dialog, place: DialogPlace, state: Origin, controller: AbortController): Promise<DialogAnswer | undefined> {
    const kind = dialog.type() as DialogKind, now = Date.now();
    state.asked = [...state.asked.filter(at => now - at < FLOOD_WINDOW_MS), now];
    const entry: Asking = { owner: place.owner, kind, message: shorten(dialog.message()), controller };
    const key = id ?? -shellId;
    this.asking.set(key, entry);
    try {
      const answer = await surface.ask(shellId, {
        kind, message: dialog.message(), defaultValue: dialog.defaultValue(), origin: hostOf(dialog.page()), repeated: state.asked.length >= REPEATED_FROM
      }, controller.signal);
      return controller.signal.aborted ? undefined : answer;
    } catch { return undefined; }
    finally { if (this.asking.get(key) === entry) this.asking.delete(key); }
  }

  private originState(id: number | undefined, origin: string): Origin {
    const key = `${id ?? '-'}|${origin}`;
    let state = this.origins.get(key);
    if (!state) this.origins.set(key, state = { times: [], asked: [], suppressed: 0, muted: false });
    return state;
  }

  private arrived(state: Origin): number {
    const now = Date.now();
    state.times = [...state.times.filter(at => now - at < FLOOD_WINDOW_MS), now].slice(-FLOOD_LIMIT - 1);
    return state.times.length;
  }

  private suppress(id: number | undefined, origin: string, state: Origin, kind: DialogKind, message: string): void {
    state.suppressed++;
    state.flush ??= setTimeout(() => this.flush(id, `${id ?? '-'}|${origin}`, kind, message), FLOOD_WINDOW_MS);
    state.flush.unref?.();
  }

  /** One line for the dialogs of a flood that got none of their own. */
  private flush(id: number | undefined, key: string, kind?: DialogKind, message = ''): void {
    const state = this.origins.get(key);
    if (!state) return;
    clearTimeout(state.flush);
    state.flush = undefined;
    if (!state.suppressed) return;
    this.s.audit.record({ pageId: id, action: 'page.dialog', status: 'warning', actor: SYSTEM_ACTOR, detail: { type: kind, message: shorten(message), repeated: state.suppressed, by: 'policy', origin: key.slice(key.indexOf('|') + 1) } });
    state.suppressed = 0;
  }

  private record(id: number | undefined, kind: DialogKind, message: string, origin: string | undefined, outcome: Outcome, act?: Act): void {
    const text = shorten(message);
    const event = this.s.audit.record({
      ...(id !== undefined ? { pageId: id } : {}), action: 'page.dialog', status: 'info', actor: outcome.by === 'user' ? LOCAL_UI_ACTOR : SYSTEM_ACTOR,
      detail: { type: kind, message: text, ...outcome, ...(origin ? { origin } : {}) }
    });
    const notice: DialogNotice = { type: kind, message: text, answer: outcome.answer, by: outcome.by, at: event.timestamp };
    if (id === undefined) return;
    // The action's own reply tells.
    if (act && this.acts.get(id) === act) { act.seen.push(notice); if (!act.wish) act.surprise(notice); } else this.keep(id, notice);
  }

  /** For the next result of a call on this tab. */
  private keep(id: number, notice: DialogNotice): void {
    const queue = this.notices.get(id) ?? { recent: [], dropped: 0 };
    queue.recent.push(notice);
    if (queue.recent.length > NOTICE_LIMIT) { queue.recent.shift(); queue.dropped++; }
    this.notices.set(id, queue);
  }
}

const shorten = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}…` : text;
function originOf(page: Page | null): string { try { return new URL(page?.url() ?? '').origin; } catch { return ''; } }
function hostOf(page: Page | null): string { try { return new URL(page?.url() ?? '').host; } catch { return ''; } }
