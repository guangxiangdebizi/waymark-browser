/**
 * The HTTP shapes the 0.9 console and shell read (DESIGN_0.9 section 2), as the frontend understands them. Types only:
 * the backend owns the implementation; src/web/mock/*.json are examples of each response. Fields marked "frontend
 * assumption" are not spelled out in DESIGN_0.9 and are listed in CHANGES.md for the backend to confirm.
 */

export type TaskStatus = 'working' | 'waiting_human' | 'done' | 'idle' | 'stopped' | 'failed';
export type ClientKind = 'claude-code' | 'codex' | 'cursor' | 'vscode' | 'workbuddy' | 'claude-desktop' | 'cli' | 'unknown';
export type HelpKind = 'login' | 'captcha' | 'approval' | 'other';

export interface TaskClient { kind: ClientKind; label: string; version?: string }

export interface NeedsLook {
  kind: HelpKind | 'error';
  reason: string;
  pageId?: number;
  since: string;
  /** Frontend assumption: the open human-help request behind it, if any. */
  helpId?: string;
}

export interface Task {
  id: string;
  name: string;
  client: TaskClient;
  mcpSession?: string;
  groupId: string;
  profile: string;
  status: TaskStatus;
  startedAt: string;
  endedAt?: string;
  lastActivityAt: string;
  currentStep?: string;
  sites: string[];
  stats: { actions: number; failed: number; tokensEst: number; secondsSaved: number };
  needsLook?: NeedsLook;
  /** Screenshot names, served by GET /api/audit/screens/:name. */
  thumbnails: string[];
  /** Frontend assumption: number of tabs the task has open now. */
  tabs?: number;
}

/** GET /api/tasks?status=&client=&q=&before=&limit=&needsLook=true */
export interface TaskList { tasks: Task[]; nextBefore?: string | null }

export interface TaskStep {
  id: string;
  at: string;
  action: string;
  /** One line a person can read ("点击「下一页」"). */
  text: string;
  status: 'success' | 'failure' | 'started' | 'info';
  pageId?: number;
  url?: string;
  screenshot?: string;
  error?: string;
  durationMs?: number;
}

export interface TaskTab { pageId: number; title: string; url: string; favicon?: string; open: boolean; error?: 'NAVIGATION_FAILED' | null }

/** GET /api/tasks/:id (steps newest first) */
export interface TaskDetail { task: Task; steps: TaskStep[]; tabs: TaskTab[] }

/** GET /api/human-help, SSE "help" */
export interface HumanHelp {
  id: string;
  taskId: string;
  taskName: string;
  client: TaskClient;
  kind: HelpKind;
  reason: string;
  pageId?: number;
  origin?: string;
  title?: string;
  status: 'pending' | 'claimed' | 'resolved' | 'cancelled';
  createdAt: string;
  resolvedAt?: string;
  note?: string;
}

/** GET /api/summary */
export interface Summary {
  now: string;
  period: 'morning' | 'afternoon' | 'evening' | 'night';
  working: number;
  savedSeconds: number;
  happeningNow: Task[];
  needsLook: HumanHelp[];
  recent: Task[];
  connected: TaskClient[];
  degraded?: boolean;
}

export interface ClientInfo { kind: ClientKind; label: string; installed: boolean; connected: boolean; lastSeen?: string; setupCommand?: string; configPath?: string }
/** GET /api/clients (frontend assumption: wrapped with the MCP address) */
export interface Clients { mcp: string; clients: ClientInfo[] }

/** GET /api/storage */
export interface Storage { totalBytes: number; screenshotsBytes: number; recordingsBytes: number; auditBytes: number; historyDays: number; oldestAt?: string }

/** GET /api/skills (frontend assumption; DESIGN 1.6 stage two) */
export interface Skill { name: string; description: string; sites: string[]; runs: number; lastRunAt?: string; createdAt: string; fromTask?: string; markdown?: string }

/** GET/POST /api/settings: the 0.8 keys plus these. */
export interface Settings09 {
  uiLanguage: string;
  notifyWhenStuck: boolean;
  tidyOnFinish: boolean;
  /** Frontend assumption: the "show when AI works on a page" switch; lockInputWhileWorking only applies when it is on. */
  showWorking: boolean;
  lockInputWhileWorking: boolean;
  forbidCrossTask: boolean;
  historyDays: number;
  theme: 'light' | 'dark' | 'system';
  /** Read-only here; profiles are edited in config/local.json. */
  profiles?: { name: string; label: string; color?: string; proxy?: string }[];
}

/**
 * GET /api/events (text/event-stream). Event names the frontend listens for; each data is JSON.
 *   task          Task (created or changed)
 *   task-removed  { id }
 *   help          HumanHelp (created or changed)
 *   status        { paused, degraded, busy }
 *   summary       {} (something on the home page changed; refetch /api/summary)
 * An unnamed message { type, data } with one of these types is accepted as well.
 */
export type ConsoleEvent =
  | { type: 'task'; data: Task }
  | { type: 'task-removed'; data: { id: string } }
  | { type: 'help'; data: HumanHelp }
  | { type: 'status'; data: { paused?: boolean; degraded?: boolean; busy?: number } }
  | { type: 'summary'; data: Record<string, never> };
