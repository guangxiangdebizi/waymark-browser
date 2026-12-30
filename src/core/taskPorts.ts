import { additionalClients, type AdditionalClient } from './clientKinds.js';
import type { PageSummary } from './options.js';
export { taskDefaults, taskSettings, type TaskSettings } from './options.js';

export type TaskStatus = 'working' | 'waiting_human' | 'done' | 'idle' | 'stopped' | 'failed';
export type LookKind = 'login' | 'captcha' | 'approval' | 'other' | 'error';
type BuiltinClient = 'claude-code' | 'codex' | 'cursor' | 'vscode' | 'workbuddy' | 'cli' | 'unknown';
export type TaskClientKind = BuiltinClient | AdditionalClient;
export interface TaskClient { kind: TaskClientKind; label: string; version?: string }
export interface GroupStyle { name?: string; color?: string; collapsed?: boolean }
export interface Task {
  id: string;
  name: string;
  client: TaskClient;
  mcpSession?: string;
  groupId: string;
  group?: GroupStyle;
  profile: string;
  status: TaskStatus;
  startedAt: string;
  endedAt?: string;
  lastActivityAt: string;
  currentStep?: string;
  sites: string[];
  stats: { actions: number; failed: number; tokensEst: number; secondsSaved: number };
  needsLook?: { kind: LookKind; reason: string; pageId?: number; since: string; helpId?: string };
  thumbnails: string[];
}

const styles: Record<BuiltinClient, [string, string]> = {
  'claude-code': ['Claude Code', '#C36346'], codex: ['Codex', '#267963'], cursor: ['Cursor', '#6454A7'],
  vscode: ['VS Code', '#2176BA'], workbuddy: ['WorkBuddy', '#9C3C86'], cli: ['Waymark CLI', '#6C6D30'],
  unknown: ['Unknown', '#626F7D']
};

export const taskColor = (kind: TaskClientKind) => Object.hasOwn(additionalClients, kind)
  ? additionalClients[kind as AdditionalClient].color : (styles[kind as BuiltinClient] ?? styles.unknown)[1];
export const taskClientName = (kind: TaskClientKind) => Object.hasOwn(additionalClients, kind)
  ? additionalClients[kind as AdditionalClient].label : (styles[kind as BuiltinClient] ?? styles.unknown)[0];
export const activeTask = (task: Task) => task.status === 'working' || task.status === 'waiting_human';
export const TASK_IDLE_MS = 15 * 60_000;
export const TASK_DISCONNECT_MS = 2 * 60_000;

export type HelpKind = 'login' | 'captcha' | 'approval' | 'other';
export interface HelpInput { kind: HelpKind; reason: string; page?: number }
export interface HelpRequest extends HelpInput {
  id: string; taskId: string; status: 'pending' | 'claimed' | 'resolved' | 'cancelled';
  createdAt: string; endedAt?: string; note?: string; challengeId?: string; test?: true;
  /** Handback alone is not proof that the requested account is signed in. */
  accountCheck?: 'required' | 'verified';
}

export const openHelp = (item: HelpRequest) => item.status === 'pending' || item.status === 'claimed';

export interface TabOwnership {
  taskId?: string;
  groupId?: string;
  error?: 'NAVIGATION_FAILED';
  touched?: boolean;
  lastUsed: number;
  /** Minutes without use after which the page may go once its task is over: its caller called it temporary (hygiene/temporaryTabs.ts). */
  temporary?: number;
  /** A temporary page that held something when its time was up is not asked again before this. */
  askAgainAt?: number;
}

export interface TaskTab extends PageSummary {
  taskId: string | null; groupId: string | null; error: 'NAVIGATION_FAILED' | null; ownerLabel: string;
  taskName?: string; sessionLabel?: string; groupName?: string; color?: string; groupCollapsed?: boolean;
  /** It closes by itself, this many minutes after its last use (TabOwnership). */
  temporary?: number;
}

export interface CloseFilter { task?: 'mine'; error?: true; idleMinutes?: number }

/** An open MCP `session` or browser lease, an open `connection` that gave no name, or a `name` that a later call may give again. */
export type TaskReach = 'session' | 'connection' | 'name';

export interface TaskStorePort {
  get(id: string): Task | undefined;
  page(id: string): number | undefined;
  /** How whoever began a task can still come back to it (TaskStore.reach). */
  reach?(id: string): TaskReach | undefined;
  /** The program that ran the task has ended, and nobody else goes by its name (#319). */
  callerEnded?(id: string): boolean;
  addThumbnail(id: string, file: string): void;
  on(event: 'task', listener: (task: Task) => void): unknown;
}

export interface HumanHelpPort {
  hostLogin?(id: string): HelpRequest | undefined;
  awaitingAccount?(page: number): HelpRequest | undefined;
  pending(page: number): HelpRequest | undefined;
  byChallenge(id: string): HelpRequest | undefined;
  request(taskId: string, input: HelpInput, challengeId?: string): HelpRequest;
  finish(id: string, status: 'resolved' | 'cancelled', note?: string): HelpRequest | undefined;
  tellAgain?(): void;
  on(event: 'change', listener: (request: HelpRequest) => void): unknown;
}

export function groupStyle(task: Task) {
  return {
    groupName: task.group?.name ?? `${task.client.label}/${task.name}`,
    color: task.group?.color ?? taskColor(task.client.kind),
    groupCollapsed: task.group?.collapsed ?? false
  };
}

export function describeTab(page: PageSummary, ownership: TabOwnership | undefined, tasks?: Pick<TaskStorePort, 'get'>): TaskTab {
  const task = ownership?.taskId ? tasks?.get(ownership.taskId) : undefined;
  return {
    ...page, taskId: ownership?.taskId ?? null, groupId: ownership?.groupId ?? null,
    error: ownership?.error ?? null, ownerLabel: task?.client.label ?? 'User',
    ...(ownership?.temporary !== undefined && !ownership.touched ? { temporary: ownership.temporary } : {}),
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
