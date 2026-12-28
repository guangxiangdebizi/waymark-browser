import type { Page } from 'playwright-core';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { Channel } from './liveContacts.js';

type Viewer = Channel | string;
type Hand = { viewer: Viewer; page: Page; owner?: symbol; timer?: NodeJS.Timeout };

/** A viewer can return only the hold it acquired. A pre-existing console hold survives. */
export class LiveHands {
  private readonly hands = new Map<number, Hand>();
  constructor(private readonly runtime: BrowserRuntime) {}

  available(id: number, viewer: Viewer) {
    const current = this.hands.get(id);
    return !current || current.viewer === viewer;
  }

  take(id: number, viewer: Viewer) {
    const page = this.runtime.livePage(id);
    if (typeof viewer !== 'string' && (viewer.signal.aborted || viewer.page !== page)) return false;
    const current = this.hands.get(id);
    if (current) return this.renew(id, viewer);
    const owner = this.runtime.isTabTakenOver(id) ? undefined : Symbol();
    // Even an unowned tab has an input lane. Interrupt queued writes once, before entering it.
    if (owner && !this.runtime.setTabTakeover(id, true, owner)) return false;
    this.hands.set(id, { viewer, page, owner });
    return this.renew(id, viewer);
  }

  renew(id: number, viewer: Viewer) {
    const hand = this.hands.get(id);
    if (!hand || hand.viewer !== viewer) return false;
    if (hand.page.isClosed() || !this.runtime.isTabTakenOver(id, hand.owner)) {
      this.drop(id, viewer);
      return false;
    }
    if (typeof viewer === 'string') {
      clearTimeout(hand.timer);
      hand.timer = setTimeout(() => this.drop(id, viewer), 5000).unref();
    }
    return true;
  }

  drop(id: number, viewer: Viewer) {
    const hand = this.hands.get(id);
    if (!hand || hand.viewer !== viewer) return;
    clearTimeout(hand.timer);
    this.hands.delete(id);
    if (!hand.page.isClosed() && hand.owner) this.runtime.setTabTakeover(id, false, hand.owner);
  }

  close() {
    for (const [id, {viewer}] of this.hands) this.drop(id, viewer);
  }
}
