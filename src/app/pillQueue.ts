import { HOVER_ALLOWANCE, type ConfirmDecision, type ConfirmDecisionKind, type ConfirmRequest } from '../core/safetyTypes.js';
/** Hover can pause the visible countdown; the main-process deadline still ends every request within this bound. */
export { HOVER_ALLOWANCE };

export interface QueuedConfirm {
  request: ConfirmRequest;
  resolve: (decision: ConfirmDecision) => void;
  timer?: ReturnType<typeof setTimeout>;
  abortCleanup?: () => void;
}

/**
 * Multi-tab safe confirmation queue so concurrent high-risk actions across tabs
 * never overwrite or silently drop one another. The main process owns each request's deadline (fail-closed):
 * the renderer's countdown is only the visible part of it.
 */
export class ConfirmPillQueue {
  private items: QueuedConfirm[] = [];
  private activeId?: string;

  constructor(private readonly onChange: (active: ConfirmRequest | undefined, pendingCount: number) => void) {}

  enqueue(request: ConfirmRequest, signal?: AbortSignal): Promise<ConfirmDecision> {
    if (signal?.aborted) {
      return Promise.resolve({ requestId: request.requestId, decision: 'cancelled', decidedBy: 'system', reason: 'Aborted before confirmation opened.' });
    }
    return new Promise<ConfirmDecision>(resolve => {
      const entry: QueuedConfirm = { request, resolve };
      const onAbort = () => this.resolve(request.requestId, 'cancelled', 'system', 'Caller or operator aborted action.');
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        entry.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.items.push(entry);
      if (!this.activeId) this.promoteNext();
      else this.onChange(this.activeRequest(), this.items.length);
    });
  }

  activeRequest(): ConfirmRequest | undefined {
    return this.items.find(i => i.request.requestId === this.activeId)?.request;
  }

  size(): number {
    return this.items.length;
  }

  resolve(requestId: string, decision: ConfirmDecisionKind, decidedBy: ConfirmDecision['decidedBy'], reason?: string): boolean {
    const idx = this.items.findIndex(i => i.request.requestId === requestId);
    if (idx < 0) return false;
    const [entry] = this.items.splice(idx, 1);
    clearTimeout(entry.timer);
    entry.abortCleanup?.();
    if (this.activeId === requestId) this.activeId = undefined;
    entry.resolve({ requestId, decision, decidedBy, reason });
    this.promoteNext();
    return true;
  }

  cancelAll(decidedBy: ConfirmDecision['decidedBy'], reason: string): number {
    const all = [...this.items];
    this.items = [];
    this.activeId = undefined;
    for (const entry of all) {
      clearTimeout(entry.timer);
      entry.abortCleanup?.();
      entry.resolve({ requestId: entry.request.requestId, decision: 'cancelled', decidedBy, reason });
    }
    this.onChange(undefined, 0);
    return all.length;
  }

  private promoteNext(): void {
    if (this.activeId || !this.items.length) {
      if (!this.items.length) this.onChange(undefined, 0);
      return;
    }
    const next = this.items[0];
    this.activeId = next.request.requestId;
    const ms = Math.max(2000, next.request.timeoutMs ?? 30_000) * HOVER_ALLOWANCE;
    next.timer = setTimeout(() => this.resolve(next.request.requestId, 'timeout', 'timeout', 'Confirmation deadline passed.'), ms);
    next.timer.unref?.();
    this.onChange(next.request, this.items.length);
  }
}
