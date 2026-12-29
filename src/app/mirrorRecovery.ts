import type { RenderProcessGoneDetails } from 'electron';

type Loss = Pick<RenderProcessGoneDetails, 'reason' | 'exitCode'>;
type Event = 'mirror.renderer_gone' | 'mirror.reloaded' | 'mirror.retry_needed';
interface MirrorPort {
  current(): boolean;
  reloadView(): Promise<void>;
  record(action: Event, loss?: Loss): void;
  offerRetry(): void;
}

/**
 * The local display is disposable. Its renderer is never the renderer of the external page (#429).
 * Try once automatically per backing document. If the replacement itself crashes, wait for an
 * explicit reload rather than starting a loop. A new document gets another independent attempt.
 */
export class MirrorRecovery {
  private state: 'ready' | 'loading' | 'restored' | 'retry' = 'ready';
  private attempt = 0;
  constructor(private readonly port: MirrorPort) {}

  navigated(): void {
    if (this.state === 'restored') this.state = 'ready';
    else if (this.state === 'retry') this.retry();
  }

  gone(loss: Loss): void {
    if (loss.reason === 'clean-exit' || !this.port.current()) return;
    this.port.record('mirror.renderer_gone', loss);
    if (this.state === 'ready') void this.restore();
    else if (this.state !== 'retry') this.failed();
  }

  /** While disconnected, Reload reconnects the view. Never replay a request in the external page. */
  retry(): boolean {
    if (this.state === 'loading') return true;
    if (this.state !== 'retry') return false;
    if (this.port.current()) void this.restore();
    return true;
  }

  private failed(): void {
    this.state = 'retry';
    this.port.record('mirror.retry_needed');
    this.port.offerRetry();
  }

  private async restore(): Promise<void> {
    this.state = 'loading';
    const attempt = ++this.attempt;
    const current = () => this.attempt === attempt && this.state === 'loading' && this.port.current();
    // Let the gone event finish; a simultaneous close or rebind takes precedence.
    await new Promise<void>(done => setImmediate(done));
    if (!current()) return;
    try { await this.port.reloadView(); }
    catch { if (current()) this.failed(); return; }
    if (!current()) return;
    this.state = 'restored';
    this.port.record('mirror.reloaded');
  }
}
