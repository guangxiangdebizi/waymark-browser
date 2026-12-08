import type { PageSummary } from '../types.js';
import type { TaskStore } from './TaskStore.js';
import { groupStyle } from './groups.js';

export interface TabOwnership {
  taskId?: string;
  groupId?: string;
  error?: 'NAVIGATION_FAILED';
  touched?: boolean;
  lastUsed: number;
}
export interface TaskTab extends PageSummary {
  taskId: string | null; groupId: string | null; error: 'NAVIGATION_FAILED' | null; ownerLabel: string;
  /** sessionLabel repeats taskName under the field name whoami uses. */
  taskName?: string; sessionLabel?: string; groupName?: string; color?: string; groupCollapsed?: boolean;
}
export interface CloseFilter { task?: 'mine'; error?: true; idleMinutes?: number }

export function describeTab(page: PageSummary, ownership: TabOwnership | undefined, tasks?: TaskStore): TaskTab {
  const task = ownership?.taskId ? tasks?.get(ownership.taskId) : undefined;
  return {
    ...page, taskId: ownership?.taskId ?? null, groupId: ownership?.groupId ?? null,
    error: ownership?.error ?? null, ownerLabel: task?.client.label ?? 'User',
    ...(task ? { taskName: task.name, sessionLabel: task.name } : {}),
    ...(task && ownership?.groupId ? groupStyle(task) : {})
  };
}

export function partitionTabs(tabs: TaskTab[], taskId: string | undefined, degraded = false) {
  const mine = [], otherAgents = [], user = [];
  for (const tab of tabs) {
    if (!tab.taskId) user.push(tab);
    else if (tab.taskId === taskId) mine.push(tab);
    else otherAgents.push(tab);
  }
  return { mine, otherAgents, user, degraded };
}

export function matchesCloseFilter(tab: TabOwnership, taskId: string | undefined, filter: CloseFilter, now = Date.now()): boolean {
  if (!filter.task && !filter.error && filter.idleMinutes === undefined) return false;
  return (!filter.task || !!taskId && tab.taskId === taskId) &&
    (!filter.error || tab.error === 'NAVIGATION_FAILED') &&
    (filter.idleMinutes === undefined || now - tab.lastUsed >= filter.idleMinutes * 60_000);
}
