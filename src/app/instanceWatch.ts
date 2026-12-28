/** What changes in another Waymark is in the window within 5 seconds, as in the console (shell/console-instances.js). */
const POLL_MS = 3000;
/** One alone is asked now and then, since a second one may be set up while the window stays open. */
const ALONE_MS = 60_000;

/**
 * While the window is on the desktop it knows the other Waymarks of this computer, their names and where something waits
 * for the person (#338). One whose window is away asks nobody: eight of them would be some forty requests a second.
 */
export class InstanceWatch {
  private timer?: ReturnType<typeof setTimeout>;
  private last = '';
  private asking = false;

  constructor(private readonly d: { shown(): boolean; list(): Promise<unknown>; send(items: unknown[]): void }) {}

  /** Now, and from then on for as long as the window is there. `anew`: whoever listens has just come and knows nothing. */
  async look(anew = false): Promise<void> {
    if (anew) this.last = '';
    if (this.asking || !this.d.shown()) return;
    clearTimeout(this.timer);
    this.asking = true;
    let items: unknown[] = [];
    try { items = (await this.d.list() as { items?: unknown[] }).items ?? []; } catch { /* it is starting or ending */ }
    this.asking = false;
    const now = JSON.stringify(items);
    if (items.length && now !== this.last) { this.last = now; this.d.send(items); }
    this.timer = setTimeout(() => void this.look(), items.length === 1 ? ALONE_MS : POLL_MS); // no answer: Waymark is starting
    this.timer.unref?.();
  }

  stop(): void { clearTimeout(this.timer); }
}
