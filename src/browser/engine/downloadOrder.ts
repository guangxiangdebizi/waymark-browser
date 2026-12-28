/** A page that has gone meanwhile says nothing; the browser's word then goes on without it. */
const WAIT_MS = 1000;

/**
 * Chrome tells of a download twice, on the connection to the browser and in the session of the page. The session's
 * events wait in a queue behind the contexts of its documents, so the browser's word can come before the news of the
 * frame the file belongs to, a hidden one that was made for it for instance. Playwright then knows no page for the
 * file and drops it. The browser's word therefore waits until the page's own has gone on. A tab opened for the file is
 * known as a tab already, and closes at once: that must not wait.
 */
export class DownloadOrder {
  private readonly held = new Map<string, { raws: string[]; timer: NodeJS.Timeout }>();
  private readonly told = new Set<string>();

  constructor(private readonly send: (raw: string) => void) {}

  /** What the browser says of a file. True: it is kept back for now. `isTab`: whether a frame is the whole of a known tab. */
  holds(raw: string, method: string, { guid, frameId }: { guid: string; frameId?: string }, isTab: (frame: string) => boolean): boolean {
    const waiting = this.held.get(guid);
    if (waiting) { waiting.raws.push(raw); return true; }
    if (method !== 'Browser.downloadWillBegin' || this.told.delete(guid) || frameId && isTab(frameId)) return false;
    const timer = setTimeout(() => this.release(guid), WAIT_MS);
    timer.unref?.();
    this.held.set(guid, { raws: [raw], timer });
    return true;
  }

  /** The page's own word has gone on, and with it everything it said before. */
  pageTold(guid: string): void { if (!this.release(guid)) this.told.add(guid); }

  close(): void { for (const { timer } of this.held.values()) clearTimeout(timer); this.held.clear(); }

  private release(guid: string): boolean {
    const waiting = this.held.get(guid);
    if (!waiting) return false;
    clearTimeout(waiting.timer);
    this.held.delete(guid);
    for (const raw of waiting.raws) this.send(raw);
    return true;
  }
}
