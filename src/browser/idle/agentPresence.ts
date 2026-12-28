import type { Page } from 'playwright-core';
import { DEFAULT_AGENT_INACTIVE_MINUTES } from '../../core/idleSettings.js';
import type { AppConfig } from '../../core/options.js';
import { activeTask, type TabOwnership, type TaskStorePort } from '../../core/taskPorts.js';

/** The part of RuntimeState that says who uses a tab. */
export interface TabUse {
  readonly config: AppConfig;
  readonly tabOwnership: Map<number, TabOwnership>;
  readonly observedAt: Map<number, number>;
  tasks?: Pick<TaskStorePort, 'get'>;
}

/**
 * Why no agent is around on a tab any more, or undefined while one is (issue #162). Idle behaviour only fills the
 * pauses of a working agent: a tab whose task ended, or that no agent has used for a while, belongs to nobody who is
 * thinking, and input on it is noise at best.
 */
export function agentAway(s: TabUse, pageId: number, now = Date.now()): string | undefined {
  const tab = s.tabOwnership.get(pageId);
  if (tab?.taskId && s.tasks) {
    const task = s.tasks.get(tab.taskId);
    if (!task || !activeTask(task)) return 'the owning task has ended';
  }
  // observedAt: the end of the last call on the tab. A tab the agent just opened has none yet, only its owner's stamp.
  const lastUse = Math.max(s.observedAt.get(pageId) ?? 0, tab?.taskId ? tab.lastUsed : 0);
  if (!lastUse) return 'no agent has used this tab';
  const limit = (s.config.browser.ambientMouse.agentInactiveMinutes ?? DEFAULT_AGENT_INACTIVE_MINUTES) * 60_000;
  return now - lastUse > limit ? 'the agent has been inactive' : undefined;
}

/** The tab idle behaviour may use now: the one an agent last operated, else the one on screen, while its agent is around. */
export function idleTarget(s: TabUse & { readonly pages: Map<number, Page>; agentPage: number; activePage: number }): { id: number; page: Page } | undefined {
  const operated = s.pages.get(s.agentPage);
  const id = operated && !operated.isClosed() ? s.agentPage : s.activePage;
  const page = s.pages.get(id);
  return page && !agentAway(s, id) ? { id, page } : undefined;
}
