import type { StripTab } from '../core/state/handoverRecord.js';

/** What it takes to put tabs into the window. Tabs of sites have the numbers of the runtime, tabs of the window those of the shell. */
export interface StripPorts {
  /** Open tabs in Chrome, Edge or Chromium that the window does not show yet. */
  unseen(): number[];
  shellOf(page: number): number | undefined;
  /** Makes the view of a tab that lives in a browser of its own. */
  mirror(page: number): Promise<void>;
  /** Opens a page of Waymark itself. */
  own(path: string, profile?: string): Promise<number | undefined>;
  arrange(order: number[], front?: number): Promise<void>;
}

/**
 * Puts the tabs of the window back as they stood before an update that left their browsers open (#496): the same ones, in
 * the same order, the same one in front. Whatever did not come through the update waits for its next use as after any restart.
 * Without a strip, as when a server left the browsers, every open tab gets its place. False: there was nothing to put back.
 */
export async function layStrip(strip: readonly StripTab[] | undefined, { unseen, shellOf, mirror, own, arrange }: StripPorts): Promise<boolean> {
  const open = new Set(unseen()), order: number[] = [];
  let front: number | undefined;
  for (const tab of strip ?? [...open].sort((a, b) => a - b).map((page): StripTab => ({ page }))) {
    // One view that cannot be made costs no other tab its place.
    if (tab.page !== undefined && open.has(tab.page)) await mirror(tab.page).catch(() => undefined);
    const shell = tab.path !== undefined ? await own(tab.path, tab.profile).catch(() => undefined) : shellOf(tab.page!);
    if (shell === undefined || order.includes(shell)) continue;
    order.push(shell);
    if (tab.front) front = shell;
  }
  if (order.length) await arrange(order, front);
  return order.length > 0;
}
