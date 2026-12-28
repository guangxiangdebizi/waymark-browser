import type { Page } from 'playwright-core';
import type { AuditEvent } from '../../audit/AuditEvent.js';
import { redactUrl } from '../../audit/AuditLog.js';
import { runAs, type Actor } from '../../audit/Actor.js';
import { withAccess, type AccessContext } from '../../core/auth/access.js';
import { authorize } from '../../core/auth/policy.js';
import type { CdpCommand, CdpGovernance } from '../../core/cdpGovernance.js';
import { WaymarkError } from '../../errors.js';
import { assertMayClose } from '../hygiene/tabOwners.js';
import type { LiveBrowser } from '../engine/attachedBrowser.js';
import { validateFiles } from '../media/Uploads.js';
import { assertStepsUnjudged, filesOf, inputNote, kindOf, refusals, type CommandKind } from './leaseRules.js';
import type { RuntimeState } from './RuntimeState.js';

/** Commands that follow each other this closely make one line in the ledger. */
const QUIET_MS = 1000;
/** How long a new page may take to become a tab. */
const TAB_WAIT_MS = 3000;

export interface LeaseCounts { navigations: number; inputs: number; scripts: number; uploads: number; refused: number }
interface Batch { inputs: Record<string, number>; chars: number; scripts: number; timer: NodeJS.Timeout }

export interface LeasedProfileInput {
  live: LiveBrowser;
  /** Who the ledger names and whose task the tabs belong to. */
  actor: Actor;
  /** The rights of whoever asked for the lease. */
  access?: AccessContext;
  /** One step of the task: what was done and in which tab. */
  step(action: string, page: number | undefined, failed: boolean): void;
  connected(): void;
  disconnected(): void;
}

/**
 * Another program at a profile's browser (#106), held to what an agent's own calls are held to: a person who takes a
 * tab has it alone, pages Waymark never opens stay closed, files leave only from the allowed folders, and the ledger
 * says what was done, without the values.
 */
export class LeasedProfile implements CdpGovernance {
  readonly counts: LeaseCounts = { navigations: 0, inputs: 0, scripts: 0, uploads: 0, refused: 0 };
  private readonly pages = new Map<string, Page>();
  /** Pages that came up for this program and are no tabs yet, with the tab that opened them. They become one once the program lets them start. */
  private readonly coming = new Map<string, number | undefined>();
  private readonly claimed = new Map<number, Promise<void>>();
  private readonly batches = new Map<number, Batch>();
  private readonly refused = new Map<string, number>();
  private over = false;

  constructor(private readonly s: RuntimeState, private readonly input: LeasedProfileInput) {}

  /** Learns the pages there are; those that come later say so themselves. */
  async watch(): Promise<void> {
    const learn = async (page: Page) => {
      const target = await this.s.targetIdOf(page).catch(() => undefined);
      if (target) this.learnt(target, page);
    };
    await Promise.all(this.input.live.context.pages().map(learn));
    const later = (page: Page) => void learn(page);
    this.input.live.context.on('page', later);
    this.unwatch = () => this.input.live.context.off('page', later);
  }
  private unwatch = () => {};

  connected(): void { this.input.connected(); }
  disconnected(): void { this.input.disconnected(); }
  /** The tab a page is. Asked anew each time: a spare page of Waymark's own becomes a tab when one is needed. */
  private idOf(target: string | undefined): number | undefined { const page = this.pages.get(target ?? ''); return page && this.s.ids.get(page); }
  hidden(target: string): boolean { const page = this.pages.get(target); return page !== undefined && !this.s.ids.has(page) && this.s.helperPages.has(page); }

  private(target: string): boolean {
    const id = this.idOf(target);
    return id !== undefined && this.withPerson(id);
  }

  private withPerson(id: number): boolean {
    const { humanHelp, tabTakeovers, takeover } = this.s;
    return tabTakeovers.has(id) || takeover.has(this.input.actor.taskId ?? '') || Boolean(humanHelp?.pending(id) ?? humanHelp?.awaitingAccount?.(id));
  }

  opened(target: string, opener?: string): void {
    const from = this.idOf(opener);
    // Another tab's popup is its owner's.
    if (opener !== undefined && (!from || this.s.tabOwnership.get(from)?.taskId !== this.input.actor.taskId)) return;
    this.coming.set(target, from);
    void this.tabOf(target).finally(() => this.coming.delete(target));
  }

  private learnt(target: string, page: Page): void {
    this.pages.set(target, page);
    const id = this.s.ids.get(page);
    if (!id || !this.coming.has(target)) return;
    this.coming.delete(target);
    if (!this.s.tabOwnership.get(id)?.taskId) this.s.ownTab(id, this.input.actor);
  }

  async before(command: CdpCommand): Promise<void | { result: unknown }> {
    const kind = kindOf(command);
    if (kind === 'waymark') return { result: {} };
    if (kind === 'plumbing') return;
    if (kind === 'leave') { setImmediate(() => this.input.disconnected()); return { result: {} }; }
    const target = command.target ?? (typeof command.params.targetId === 'string' ? command.params.targetId : undefined);
    const as = <T>(work: () => T): T => this.input.access ? withAccess(this.input.access, () => runAs(this.input.actor, work)) : runAs(this.input.actor, work);
    return as(async () => {
      let id: number | undefined;
      try {
        if (this.over) throw new WaymarkError('TASK_STOPPED', 'This lease is over.');
        this.permitted(kind, command);
        // Nobody can hold a page that is no tab yet; whoever holds the tab it came from does.
        const early = target !== undefined && this.coming.has(target);
        id = early ? this.coming.get(target) : target ? await this.tabOf(target) : undefined;
        if (target && !id && !early) throw new WaymarkError('PAGE_UNKNOWN', 'This page is not a tab of the leased profile; nothing was sent.');
        if (id) await this.hold(id);
        else this.s.assertNotPaused();
        await this.allow(kind, command, id);
        this.note(kind, command, id);
      } catch (error) { this.noteRefusal(kind, id, error); throw error; }
    });
  }

  /** What no tab and no moment changes. */
  private permitted(kind: CommandKind, { method }: CdpCommand): void {
    assertStepsUnjudged(this.s.config);
    if (kind === 'identity') throw refusals.identity();
    if (kind === 'browser') throw refusals.browser(method);
    const { principal } = this.input.access ?? {};
    if (kind === 'cookies' && principal && !authorize(principal, { scope: 'cookies' }).ok) throw refusals.cookies();
  }

  /** The same question before every command: may this caller write to this tab now? */
  private async hold(id: number): Promise<void> {
    const ask = () => { this.s.assertAllowed(id); this.s.writeGuard(id); };
    ask();
    let claim = this.claimed.get(id);
    if (!claim) this.claimed.set(id, claim = this.s.claim(id, true));
    await claim.catch(error => { this.claimed.delete(id); throw error; });
    // Waiting for the page to come to rest took a moment, in which a person may have taken the tab.
    ask();
  }

  private async allow(kind: CommandKind, { method, params }: CdpCommand, id: number | undefined): Promise<void> {
    if (kind === 'navigate' && typeof params.url === 'string') {
      await this.s.privilegedHook({ kind: 'navigate', url: params.url, ...(id ? { pageId: id } : {}) });
      this.s.egress.assert(this.input.live.profile, params.url);
    }
    if (kind === 'upload') {
      const files = filesOf(params);
      if (!files.length) throw refusals.payload();
      await validateFiles(files, this.s.config);
    }
    if (id && (method === 'Target.closeTarget' || method === 'Page.close')) assertMayClose(this.s, id);
    if (method === 'Target.closeTarget' && id) {
      const { agent, session, window } = this.input.actor;
      this.s.pendingClose.set(id, { kind: 'agent', agent, session, window });
    }
  }

  private note(kind: CommandKind, command: CdpCommand, id: number | undefined): void {
    if (kind === 'navigate') {
      this.counts.navigations++;
      this.flush(id);
      const { url } = command.params;
      this.record('cdp.external.navigate', id, { ...(typeof url === 'string' ? { url: redactUrl(url) } : {}), how: command.method.split('.')[1] });
    } else if (kind === 'upload') {
      this.counts.uploads++;
      this.flush(id);
      this.record('cdp.external.upload', id, { files: filesOf(command.params).length });
    } else if (kind === 'cookies') {
      this.record('cdp.external.cookies', id, { how: command.method.split('.')[1] });
    } else {
      const batch = this.batch(id ?? 0);
      if (kind === 'input') {
        const { kind: device, chars } = inputNote(command);
        this.counts.inputs++;
        batch.inputs[device] = (batch.inputs[device] ?? 0) + 1;
        batch.chars += chars;
      } else { this.counts.scripts++; batch.scripts++; }
    }
  }

  private batch(id: number): Batch {
    const known = this.batches.get(id);
    if (known) { known.timer.refresh(); return known; }
    const timer = setTimeout(() => this.flush(id), QUIET_MS);
    timer.unref();
    const batch: Batch = { inputs: {}, chars: 0, scripts: 0, timer };
    this.batches.set(id, batch);
    return batch;
  }

  /** Writes what a tab got since the last line: one step of the program, not one line per event. */
  private flush(id = 0): void {
    const batch = this.batches.get(id);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.batches.delete(id);
    const input = Object.keys(batch.inputs).length > 0, page = this.s.pages.get(id);
    const event = this.record(input ? 'cdp.external.input' : 'cdp.external.script', id || undefined, { ...batch.inputs, ...(batch.chars ? { characters: batch.chars } : {}), ...(batch.scripts ? { scripts: batch.scripts } : {}) });
    // The evidence every agent's step gets; what a person types into a tab they took meanwhile is none.
    if (page && !this.over && !this.withPerson(id)) void this.s.capturePage(page, event);
  }

  private record(action: string, id: number | undefined, detail: Record<string, unknown>): AuditEvent {
    const event = this.s.audit.record({ actor: this.input.actor, action, status: 'success', ...(id ? { pageId: id } : {}), profile: this.input.live.profile, detail });
    this.input.step(action, id, false);
    return event;
  }

  /** Clients try again on their own; the ledger names each refusal once in a while and the lease's end tells how many there were. */
  private noteRefusal(kind: CommandKind, id: number | undefined, error: unknown): void {
    const code = error instanceof WaymarkError ? error.code : 'ERROR', key = `${id ?? 0} ${kind} ${code}`, now = Date.now();
    this.counts.refused++;
    if (now - (this.refused.get(key) ?? 0) < QUIET_MS * 5) return;
    this.refused.set(key, now);
    const action = `cdp.external.${['navigate', 'input', 'upload', 'cookies', 'script'].includes(kind) ? kind : 'command'}`;
    this.s.audit.record({ actor: this.input.actor, action, status: 'failure', ...(id ? { pageId: id } : {}), profile: this.input.live.profile, error: code, detail: { refused: true } });
    this.input.step(action, id, true);
  }

  /** The number of the tab a page is, once Waymark has taken it up. */
  private async tabOf(target: string): Promise<number | undefined> {
    for (const until = Date.now() + TAB_WAIT_MS; ;) {
      if (!this.idOf(target)) for (const page of this.input.live.context.pages()) if (await this.s.targetIdOf(page).catch(() => undefined) === target) this.learnt(target, page);
      const id = this.idOf(target);
      if (id || this.hidden(target)) return id;
      if (this.over || Date.now() > until) return undefined;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  /** The client is gone: its tabs are at rest. */
  letGo(): void {
    for (const id of [...this.batches.keys()]) this.flush(id);
    for (const [id, claim] of this.claimed) void claim.then(() => runAs(this.input.actor, () => this.s.release(id)), () => undefined);
    this.claimed.clear();
  }

  end(): void { this.over = true; this.unwatch(); this.letGo(); }
}
