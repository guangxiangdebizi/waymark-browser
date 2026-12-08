import { z } from 'zod';
import { pageArg, type ToolContext } from './context.js';
import { groupStyle, requireGroup } from '../../tasks/groups.js';
import { usage, WaymarkError } from '../../errors.js';

export function registerTabGroups({ server, runtime, wrap, tasks }: ToolContext) {
  server.registerTool('tab_groups', {
    description: 'List task groups and their tab ids. Update your group name, hex color or collapsed state. Move one of your tabs into your group or remove it without closing the tab or changing its task owner.',
    inputSchema: {
      action: z.enum(['list', 'update', 'move', 'remove']).default('list'), page: pageArg,
      groupId: z.string().min(1).max(80).optional(), name: z.string().trim().min(1).max(80).optional(),
      color: z.string().regex(/^#[\da-f]{6}$/i).optional(), collapsed: z.boolean().optional()
    }
  }, wrap('tab_groups', async ({ action, page, groupId, name, color, collapsed }, actor) => {
    const own = action !== 'list' ? requireGroup(tasks, actor.taskId, groupId) : undefined;
    if (own && runtime.isPaused()) throw new WaymarkError('PAUSED', 'Waymark automation is paused.');
    if (action === 'update') {
      const style = Object.fromEntries(Object.entries({ name, color, collapsed }).filter(([, value]) => value !== undefined));
      if (!Object.keys(style).length) throw usage('Provide a name, color or collapsed state.');
      tasks!.styleGroup(own!, style);
    }
    const moved = action === 'move' || action === 'remove'
      ? await runtime.setGroupMembership(page, own!.id, action === 'move' ? own!.groupId : undefined) : undefined;
    const groups = (tasks?.ordered() ?? []).filter(task => task.id === actor.taskId ||
      [...runtime.tabOwnership.values()].some(tab => tab.groupId === task.groupId)).map(task => ({
      id: task.groupId, taskId: task.id, mine: task.id === actor.taskId, ...groupStyle(task),
      pages: [...runtime.tabOwnership].filter(([, tab]) => tab.groupId === task.groupId).map(([id]) => id)
    }));
    runtime.audit.record({ action: 'tab_groups', status: 'success', pageId: moved, detail: { action, groupId: own?.groupId, count: groups.length } });
    return { ok: true, groups, ...(moved !== undefined ? { page: moved } : {}) };
  }));
}
