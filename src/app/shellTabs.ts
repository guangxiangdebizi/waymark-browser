import type { Page } from 'playwright-core';
import { shellIdForTarget } from '../browser/TabEvents.js';
import { WaymarkError } from '../errors.js';

/** The part of the shell bridge (boot.ts ShellBridge) that acts on native tabs. */
export interface NativeTabs {
  activate(id: number): Promise<void>;
  close(id: number): Promise<void>;
  /** The native tab showing a DevTools target (webContents.fromDevToolsTargetId). */
  tabOf?(targetId: string): Promise<number | undefined>;
}

/**
 * The desktop shell's tab (its webContents id) for each runtime page, by DevTools target id: Page objects are replaced
 * when the connection is restored, target ids are not. The runtime factory records the tabs it makes. Tabs opened any
 * other way (a target=_blank link, window.open, the user's new tab) are looked up in the shell by target id when first
 * needed: through the bridge's tabOf, or TabEvents when the runtime shares the shell's process. Before, only factory
 * tabs were known, and closing or activating any other tab did nothing while tabs reported success (issue #14).
 */
export function shellTabs(targetIdOf: (page: Page) => Promise<string | undefined>, shell: NativeTabs) {
  const byTarget = new Map<string, number>();
  const of = async (page: Page): Promise<number | undefined> => {
    const target = await targetIdOf(page);
    if (!target) return undefined;
    let id = byTarget.get(target);
    if (id === undefined) {
      id = shell.tabOf ? await shell.tabOf(target).catch(() => undefined) : shellIdForTarget(target);
      if (id !== undefined) byTarget.set(target, id);
    }
    return id;
  };
  return {
    of,
    remember(target: string, id: number): void { byTarget.set(target, id); },
    forget(target: string): void { byTarget.delete(target); },
    async activate(page: Page): Promise<void> {
      const id = await of(page);
      // Every tab of the window has a target the shell knows; one it cannot find is going away.
      if (id === undefined) throw new WaymarkError('PAGE_CLOSED', 'The Waymark window no longer has a tab for this page; list tabs again.');
      await shell.activate(id);
    },
    /** A tab the shell cannot name is closed through its own DevTools target, never just forgotten (tabs close then checks it is gone). */
    async close(page: Page): Promise<void> {
      const target = await targetIdOf(page);
      const id = await of(page);
      if (target) byTarget.delete(target);
      if (id === undefined) await page.close(); else await shell.close(id);
    }
  };
}
