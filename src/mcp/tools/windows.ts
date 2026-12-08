import { z } from 'zod';
import { type ToolContext } from './context.js';
import { usage, WaymarkError } from '../../errors.js';

export function registerWindows({ server, runtime, wrap, windows }: ToolContext) {
  server.registerTool('windows', {
    description: 'List desktop browser windows. Create a separate window with one task-owned tab, or close a window created by your task. Main and operator windows cannot be closed by this tool. Chromium server mode returns UNSUPPORTED.',
    inputSchema: { action: z.enum(['list', 'create', 'new', 'close']).default('list'), windowId: z.number().int().positive().optional(),
      url: z.url({ protocol: /^https?$/ }).optional(), profile: z.string().min(1).max(32).optional() }
  }, wrap('windows', async ({ action, windowId, url, profile }, actor) => {
    if (!windows) throw new WaymarkError('UNSUPPORTED', 'Windows are available only in Waymark desktop mode.');
    let result: Record<string, unknown>;
    let page: number | undefined;
    if (action === 'list') result = { windows: windows.list().map(item => ({ ...item, mine: item.page !== undefined && !!actor.taskId && runtime.tabOwnership.get(item.page)?.taskId === actor.taskId })) };
    else {
      if (!actor.taskId) throw usage('Connect an MCP task to manage a browser window.');
      if (action === 'close') {
        const item = windows.list().find(item => item.id === windowId);
        if (!item) throw usage('Pass a window id from windows list.');
        page = item.page;
        if (page === undefined || runtime.tabOwnership.get(page)?.taskId !== actor.taskId) {
          throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'Only windows belonging to your task can be closed.');
        }
        await runtime.tabs('close', page);
        result = { closed: item.id, page };
      } else {
        const tab = await runtime.tabs('new', undefined, url, { profile }) as { id: number; ok?: boolean; page?: number };
        if (tab.ok === false) return tab;
        page = tab.id;
        try {
          const native = runtime.shellTabOf(page);
          if (native === undefined) throw new WaymarkError('UNSUPPORTED', 'This desktop does not expose a native tab for the window.');
          result = { window: windows.attach(native, page), page };
        } catch (error) {
          await runtime.tabs('close', page).catch(() => undefined);
          throw error;
        }
      }
    }
    runtime.audit.record({ action: 'windows', pageId: page, status: 'success', detail: { action, windowId } });
    return result;
  }));
}
