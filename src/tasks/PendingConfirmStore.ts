import { EventEmitter } from 'node:events';
import { DRAFT_EDIT_LIMIT, HOVER_ALLOWANCE, type ConfirmDecision, type ConfirmPort, type ConfirmRequest } from '../core/safetyTypes.js';
import { WaymarkError } from '../errors.js';

export interface PendingConfirm extends ConfirmRequest { createdAt: string; expiresAt: string }
export interface SettledConfirm extends Pick<ConfirmDecision, 'requestId' | 'decision' | 'decidedBy'> { pageId: number; at: string }

interface Waiting { item: PendingConfirm; settle(decision: ConfirmDecision): void; answered: AbortSignal; /** The desktop window has it. */ offered?: boolean }
/** Answers given are kept for a while, so that a second person who answers is told what became of it. */
const KEPT = 50;

export interface ConfirmStoreDeps {
  /** The desktop window's own place to answer, when it has one now. */
  surface?: () => ConfirmPort | undefined;
  now?: () => number;
}

/**
 * Where actions wait for a person's yes (#102). It does not depend on a window: every open question can be read and
 * answered over HTTP, so the console, a phone that shows it, and the command line all work, and the desktop pill is one
 * more place. The first answer counts, and takes the question away everywhere. No answer in time is a no.
 *
 * Emits `required` (PendingConfirm) and `resolved` (SettledConfirm).
 */
export class PendingConfirmStore extends EventEmitter implements ConfirmPort {
  private readonly waiting = new Map<string, Waiting>();
  private readonly settled = new Map<string, SettledConfirm>();

  constructor(private readonly deps: ConfirmStoreDeps = {}) { super(); }

  isAvailable(): boolean { return true; }

  list(): PendingConfirm[] { return [...this.waiting.values()].map(({ item }) => item); }

  /** Whether the person at the desktop window sees the questions there anyway. */
  shownOnDesktop(): boolean { return Boolean(this.deps.surface?.()?.isAvailable()); }

  requestConfirm(request: ConfirmRequest, signal?: AbortSignal): Promise<ConfirmDecision> {
    const { requestId } = request;
    if (signal?.aborted) return Promise.resolve({ requestId, decision: 'cancelled', decidedBy: 'system', reason: 'Aborted before confirmation opened.' });
    const shown = this.shownOnDesktop();
    const now = this.deps.now?.() ?? Date.now(), limitMs = Math.max(2000, request.timeoutMs);
    const item: PendingConfirm = { ...request, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + limitMs).toISOString() };
    return new Promise<ConfirmDecision>(resolve => {
      const answered = new AbortController();
      const settle = (decision: ConfirmDecision) => {
        if (!this.waiting.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const record: SettledConfirm = { requestId, pageId: request.pageId, decision: decision.decision, decidedBy: decision.decidedBy, at: new Date(this.deps.now?.() ?? Date.now()).toISOString() };
        this.settled.set(requestId, record);
        if (this.settled.size > KEPT) this.settled.delete(this.settled.keys().next().value!);
        // The pill goes when somebody answered elsewhere.
        answered.abort();
        this.emit('resolved', record);
        resolve(decision);
      };
      const onAbort = () => settle({ requestId, decision: 'cancelled', decidedBy: 'system', reason: 'Caller or operator aborted action.' });
      // The pill stops its countdown while the person points at it, so it may take longer than the limit, within a bound.
      const timer = setTimeout(() => settle({ requestId, decision: 'timeout', decidedBy: 'timeout', reason: 'Confirmation deadline passed.' }), shown ? limitMs * HOVER_ALLOWANCE : limitMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.set(requestId, { item, settle, answered: answered.signal });
      this.emit('required', item);
      this.offer();
    });
  }

  /** Hands what waits to the desktop window, now and whenever that comes to the desktop: a question may be older than the window. */
  offer(): void {
    const surface = this.deps.surface?.();
    if (!surface?.isAvailable()) return;
    for (const waiting of this.waiting.values()) {
      if (waiting.offered) continue;
      waiting.offered = true;
      const left = Date.parse(waiting.item.expiresAt) - (this.deps.now?.() ?? Date.now());
      // A window that closed cannot answer, and says nothing about the other places.
      const back = () => { waiting.offered = false; };
      void surface.requestConfirm({ ...waiting.item, timeoutMs: Math.max(2000, left) }, waiting.answered).then(decision => { if (decision.decision === 'unavailable') back(); else waiting.settle(decision); }, back);
    }
  }

  cancelConfirm(requestId: string, reason = 'Cancelled'): void {
    this.waiting.get(requestId)?.settle({ requestId, decision: 'cancelled', decidedBy: 'system', reason });
  }

  /** A person's answer. Throws when the question is no longer open, with what became of it. */
  decide(requestId: string, answer: { decision: 'allow' | 'deny' | 'deny-takeover'; decidedBy: ConfirmDecision['decidedBy']; editedValue?: string }): PendingConfirm {
    const open = this.waiting.get(requestId);
    if (!open) {
      const before = this.settled.get(requestId);
      if (!before) throw new WaymarkError('USAGE', 'There is no such confirmation.', { requestId, reason: 'unknown' });
      throw new WaymarkError('USAGE', `This confirmation is no longer open: ${before.decision} (${before.decidedBy}).`, { requestId, reason: 'settled', decision: before.decision, decidedBy: before.decidedBy });
    }
    const { editedValue } = answer;
    if (editedValue !== undefined) {
      if (answer.decision !== 'allow') throw new WaymarkError('USAGE', 'A changed text goes with allow.', { requestId, reason: 'edit' });
      if (open.item.draftPreview?.[0]?.text === undefined) throw new WaymarkError('USAGE', 'The text of this confirmation cannot be changed here. Deny it, or take over the tab and change it there.', { requestId, reason: 'edit' });
      if (!editedValue.trim() || editedValue.length > DRAFT_EDIT_LIMIT) throw new WaymarkError('USAGE', `The changed text needs 1 to ${DRAFT_EDIT_LIMIT} characters.`, { requestId, reason: 'edit' });
    }
    open.settle({ requestId, decision: answer.decision, decidedBy: answer.decidedBy, ...(editedValue === undefined ? {} : { editedValue }) });
    return open.item;
  }
}
