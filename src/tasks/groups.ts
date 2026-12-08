import { usage, WaymarkError } from '../errors.js';
import { taskColor, type Task, type TaskStore } from './TaskStore.js';

export interface GroupStyle { name?: string; color?: string; collapsed?: boolean }

export function groupStyle(task: Task) {
  return {
    groupName: task.group?.name ?? `${task.client.label}/${task.name}`,
    color: task.group?.color ?? taskColor(task.client.kind),
    groupCollapsed: task.group?.collapsed ?? false
  };
}

export function requireGroup(tasks: TaskStore | undefined, taskId: string | undefined, groupId: string | undefined) {
  const task = taskId ? tasks?.get(taskId) : undefined;
  if (!task) throw usage('Connect an MCP task to manage a tab group.');
  if (groupId !== undefined && groupId !== task.groupId) {
    throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', 'Only your task group can be changed.');
  }
  return task;
}
