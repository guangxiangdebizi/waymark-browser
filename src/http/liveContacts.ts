import type { Response } from 'express';
import type { CDPSession, Frame, Page } from 'playwright-core';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { LiveContact } from '../browser/input/LiveContact.js';
import { replayContact } from '../browser/input/ReplayExecutor.js';
import { pageInput } from '../browser/input/device.js';
import { streamChunk } from '../core/manualInput.js';

export type Channel = { page: Page; session: CDPSession; signal: AbortSignal };
type Entry = { contact: LiveContact; result: Promise<boolean>; channel?: Channel };

export class LiveContacts {
  private readonly open = new Map<number, Entry>();
  private readonly closed = new Set<string>();
  constructor(private readonly runtime: BrowserRuntime) {}

  private retire(id: string) {
    this.closed.add(id);
    if (this.closed.size > 2048) this.closed.delete(this.closed.values().next().value!);
  }

  private begin(pageId: number, id: string, page: Page, channel?: Channel) {
    const touch = pageInput(page) === 'touch';
    // A warm duplex connection starts with one frame of jitter allowance. Late samples still use slip().
    const contact = new LiveContact(id, () => this.runtime.livePage(pageId) === page &&
      !page.isClosed() && touch === (pageInput(page) === 'touch'), channel ? 16 : undefined);
    const stop = () => contact.stop();
    channel?.signal.addEventListener('abort', stop);
    const navigate = (frame: Frame) => { if (frame === page.mainFrame()) stop(); };
    page.on('framenavigated', navigate).on('close', stop).on('crash', stop);
    const result = this.runtime.manualInput(pageId, async current => {
      if (page !== current) throw new Error('Target changed');
      await replayContact(page, contact, touch, channel?.session);
    }).then(() => true, () => false).then(ok => {
      stop();
      channel?.signal.removeEventListener('abort', stop);
      page.off('framenavigated', navigate).off('close', stop).off('crash', stop);
      this.open.delete(pageId);
      this.retire(id);
      this.runtime.audit.record({action:'human.raw', pageId, status:ok?'success':'warning',
        detail:{samples:contact.delivered, characters:0}});
      return ok;
    });
    const entry = { contact, result, channel };
    this.open.set(pageId, entry);
    return entry;
  }

  async receive(pageId: number, body: unknown, res: Response) {
    const ok = await this.accept(pageId, body, undefined, res);
    if (!ok) return res.status(409).json({ok:false, error:'Gesture interrupted. Check the page before retrying.'});
    return res.json({ok:true});
  }

  async accept(pageId: number, body: unknown, channel?: Channel, res?: Response, claim?: () => boolean) {
    const id = (body as {id?:unknown})?.id;
    if (typeof id !== 'string' || id.length > 64 || this.closed.has(id)) return false;
    let entry = this.open.get(pageId);
    if (entry && entry.channel !== channel) return false;
    const packet = streamChunk.safeParse(body);
    if ((body as {cancel?:unknown}).cancel === true || (entry && entry.contact.id !== id) ||
        !packet.success || (!entry && packet.data.chunk !== 0)) {
      if (entry?.contact.id === id) entry.contact.stop();
      this.retire(id);
      return false;
    }
    try {
      if (claim && !claim()) return false;
      entry ??= this.begin(pageId, id, channel?.page ?? this.runtime.livePage(pageId), channel);
      const {contact,result} = entry;
      res?.once('close', () => { if (!res.writableEnded) contact.stop(); });
      const state = contact.accept(packet.data.chunk, packet.data.samples);
      if (state === 'error') { contact.stop(); return false; }
      return state !== 'end' || await result;
    } catch {
      entry?.contact.stop();
      return false;
    }
  }
}
