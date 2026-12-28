import type { CDPSession, Page } from 'playwright-core';

export interface Pictures {
  send: (jpeg: Buffer, serial: number) => void;
  failed: () => void;
}

/** One credit while a viewer decodes. A burst replaces the pending picture, never an input. */
export class LiveViewport {
  private pending?: string;
  private outstanding = 0;
  private serial = 0;
  private timer?: NodeJS.Timeout;
  private last = -Infinity;
  private stopped = false;

  constructor(readonly session: CDPSession, private readonly pictures: Pictures, private readonly interval: number) {}

  private readonly frame = ({ data, sessionId }: {data: string; sessionId: number}) => {
    void this.session.send('Page.screencastFrameAck', { sessionId }).catch(this.pictures.failed);
    this.offer(data);
  };

  private offer(data: string) {
    if (this.stopped) return;
    this.pending = data;
    this.flush();
  }

  private flush() {
    if (this.outstanding || !this.pending || this.timer || this.stopped) return;
    const wait = this.interval - (performance.now() - this.last);
    if (wait > 1) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, wait);
      return;
    }
    this.last = performance.now();
    this.outstanding = ++this.serial;
    const jpeg = Buffer.from(this.pending, 'base64');
    this.pending = undefined;
    this.pictures.send(jpeg, this.serial);
  }

  displayed(serial: number) {
    if (serial !== this.outstanding) return;
    this.outstanding = 0;
    this.flush();
  }

  async start() {
    this.session.on('Page.screencastFrame', this.frame);
    await this.session.send('Page.startScreencast', { format: 'jpeg', quality: 82 });
    // A static background tab may not repaint when capture starts.
    if (!this.serial && !this.stopped) {
      const shot = await this.session.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
      if (!this.serial) this.offer(shot.data);
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.pending = undefined;
    this.session.off('Page.screencastFrame', this.frame);
    await this.session.send('Page.stopScreencast').catch(() => undefined);
    await this.session.detach().catch(() => undefined);
  }
}

export async function liveViewport(page: Page, pictures: Pictures, watching: boolean) {
  return new LiveViewport(await page.context().newCDPSession(page), pictures, watching ? 450 : 0);
}
