import { usage, WaymarkError } from '../errors.js';
import { groupStyle } from '../core/taskPorts.js';
import type { TaskStore } from './TaskStore.js';
export { groupStyle };

export function requireGroup(tasks: TaskStore | undefined, taskId: string | undefined, groupId: string | undefined) {
  const task = taskId ? tasks?.get(taskId) : undefined;
  if (!task) throw usage('Connect an MCP task to manage a tab group.');
  if (groupId !== undefined && groupId !== task.groupId) {
    throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'Only your task group can be changed.');
  }
  return task;
}
