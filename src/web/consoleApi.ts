import type { ConsoleHumanHelp as HumanHelp } from '../core/ports.js';
export type { HumanHelp };
/**
 * The HTTP shapes the 0.9 console and shell read (DESIGN_0.9 section 2), as the frontend understands them. Types only:
 * the backend owns the implementation; src/web/mock/*.json are examples of each response. Fields marked "frontend
 * assumption" are not spelled out in DESIGN_0.9 and are listed in CHANGES.md for the backend to confirm.
 */

export type TaskStatus = 'working' | 'waiting_human' | 'done' | 'idle' | 'stopped' | 'failed';
export type ClientKind = import('../core/taskPorts.js').TaskClientKind | 'claude-desktop';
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

/** GET /api/tasks?status=&client=&q=&before=&limit=&needsLook=true&ids=a,b */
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

/** GET /api/tasks/:id (steps newest first). `?steps=150` gives the newest and says in `stepsTotal` how many there are; `?timeline=0` leaves the ledger entries out. */
export interface TaskDetail { task: Task; steps: TaskStep[]; stepsTotal?: number; tabs: TaskTab[] }

/** GET /api/summary. `?savings=0` leaves out `savedTokens`, an estimate that goes through a month of the ledger. */
export interface Summary {
  now: string;
  period: 'morning' | 'afternoon' | 'evening' | 'night';
  working: number;
  savedSeconds: number;
  savedTokens?: number;
  happeningNow: Task[];
  needsLook: HumanHelp[];
  recent: Task[];
  connected: TaskClient[];
  degraded?: boolean;
}

export interface ClientInfo { kind: ClientKind; label: string; installed: boolean; connected: boolean; lastSeen?: string; configured?: boolean; active?: boolean; setupIssue?: 'invalid' | 'disabled' | 'update'; setupConfig?: string; installUrl?: string; setupCommand?: string; configPath?: string; /** The address of another Waymark, when its file names that one. */ elsewhere?: string }
/** GET /api/clients (frontend assumption: wrapped with the MCP address) */
export interface Clients { mcp: string; clients: ClientInfo[]; imports?: ClientInfo[]; manual?: string }

/** GET /api/storage: the last count at once, true at `countedAt`; none yet right after a start. While `counting`, a newer one is on its way. */
export interface Storage { counting: boolean; countedAt?: string; totalBytes?: number; screenshotsBytes?: number; recordingsBytes?: number; auditBytes?: number; /** Files that runs of schedules left. */ resultsBytes?: number; /** Answers of sites as the strategies got them (collecting.keepRawDays). */ answersBytes?: number; /** The records of runs, with what each returned (schedules.runDays). */ runsBytes?: number; /** Of the assistant (assistant.keepDays). */ conversationsBytes?: number; historyDays?: number }
/** POST /api/storage/cleanup: what went, or with `dryRun` would go. */
export interface Cleanup { ok: true; dryRun: boolean; freedBytes: number; parts: Array<{ kind: 'steps' | 'screenshots' | 'recordings' | 'tasks' | 'runs' | 'conversations'; count: number; bytes: number }> }

/** GET /api/skills (frontend assumption; DESIGN 1.6 stage two) */
export interface Skill { name: string; description: string; sites: string[]; runs: number; lastRunAt?: string; createdAt: string; fromTask?: string; markdown?: string }

/** GET/POST /api/settings: the 0.8 keys plus these. */
export interface Settings09 {
  uiLanguage: string;
  uiTimezone: string;
  systemTimezone: string;
  /** Chosen for this browser alone, and kept in it (src/core/readerClock.ts); '' where nobody has. */
  readerTimezone: string;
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
 *   safety.confirm_required  PendingConfirm (src/tasks/PendingConfirmStore.ts): an action waits for a person's yes
 *   safety.confirm_resolved  { requestId, decision, decidedBy }: answered somewhere, or its time ran out
 *   summary       {} (something on the home page changed; refetch /api/summary)
 *   changed       { of } (src/http/changes.ts): schedules, automations, accounts, settings and so on were changed somewhere; read them again
 * An unnamed message { type, data } with one of these types is accepted as well.
 */
export type ConsoleEvent =
  | { type: 'task'; data: Task }
  | { type: 'task-removed'; data: { id: string } }
  | { type: 'help'; data: HumanHelp }
  | { type: 'status'; data: { paused?: boolean; degraded?: boolean; busy?: number } }
  | { type: 'changed'; data: { of: import('../http/changes.js').Shown } }
  | { type: 'summary'; data: Record<string, never> };
