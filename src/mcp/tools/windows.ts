import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import { type ToolContext } from './context.js';
import { LOCAL_PREVIEW } from '../../core/safetyTypes.js';
import { usage, WaymarkError } from '../../errors.js';
import { arrangeWindows, layouts } from '../../browser/WindowLayout.js';

export function windowUrl(input: string, allowLocalFile = false): string {
  const url = new URL(input);
  if (url.protocol !== 'file:') return input;
  if (!allowLocalFile) throw usage('Set allowLocalFile:true to preview a trusted local HTML file.');
  let path: string;
  try { path = fileURLToPath(url); }
  catch { throw usage('Use a local file:/// URL, not a network share.'); }
  if (url.host || /^[/\\]{2}/.test(path) || !/\.html?$/i.test(path) || /[\x00-\x1f]/.test(path)) {
    throw usage('Local previews require a local .html or .htm file, not a network share.');
  }
  return url.href;
}

export function registerWindows({ server, runtime, wrap, windows }: ToolContext) {
  server.registerTool('windows', {
    description: 'Arrange browser windows. Desktop: list, create or close your task window. Trusted local HTML needs allowLocalFile:true.',
    inputSchema: { action: z.enum(['list', 'create', 'new', 'close','arrange']).default('list'), layout:z.enum(layouts).optional(), windowId: z.number().int().positive().optional(),
      url: z.url({ protocol: /^(?:https?|file)$/ }).optional(), allowLocalFile: z.boolean().optional(), profile: z.string().min(1).max(32).optional() }
  }, wrap('windows', async ({ action, layout, windowId, url, profile, allowLocalFile }, actor) => {
    if (action === 'arrange') {
      const result = await arrangeWindows(runtime.externalWindowPages(), layout ?? 'grid', windows);
      runtime.audit.record({ action:'windows', status:result.complete?'success':'warning', detail:{action,layout,arranged:result.arranged} });
      return result;
    }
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
        const target = url ? windowUrl(url, allowLocalFile) : undefined;
        const tab = await runtime.tabs('new', undefined, target, { profile, [LOCAL_PREVIEW]: Boolean(target?.startsWith('file:')) }) as { id: number; ok?: boolean; page?: number };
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
