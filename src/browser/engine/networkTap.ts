import type { UpCall } from './stealthWorlds.js';

/**
 * What the DevTools proxy shows of the traffic it carries anyway (#196). Playwright turns the Network domain on for
 * every tab, frame and worker it controls, so listening needs no session of its own and changes nothing for a page or
 * for the session that holds a tab's identity (targetOwners.ts).
 */
export interface NetworkTap { connect(call: UpCall): TapConnection }

export interface TappedTarget { type: string; targetId: string; url: string; parent?: string }

export interface TapConnection {
  /** A session that holds a target; one that comes to it later is not reported. The target may still be paused. */
  attached(sid: string, target: TappedTarget): void;
  detached(sid: string): void;
  /** An event of such a session. True: it answers something the tap asked for, and the client does not get it. */
  event(sid: string, method: string, params: any): boolean;
  /** The client is about to do this. A promise: it waits for it, though never for long. */
  before(sid: string | undefined, method: string, params: any): Promise<void> | undefined;
  closed(): void;
}

/** Commands after which a document is gone, and with it the last chance to see what it sends. */
const LEAVES = new Set(['Target.closeTarget', 'Page.close', 'Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry']);
export const leavesDocument = (method: unknown): boolean => typeof method === 'string' && LEAVES.has(method);
const TAPPED = /^(?:Network\.|Fetch\.requestPaused$|Page\.frame(?:StartedNavigating|Navigated)$)/;
export const isTapped = (method: unknown): boolean => typeof method === 'string' && TAPPED.test(method);
