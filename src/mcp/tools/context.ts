import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import type { Actor } from '../../audit/Actor.js';
import type { TaskStore } from '../../tasks/TaskStore.js';
import type { ProfileMemory } from '../../tasks/ProfileMemory.js';
import type { SkillStore } from '../../tasks/skills.js';
import type { WindowPort } from '../../browser/WindowPort.js';
import type { HumanHelp } from '../../tasks/HumanHelp.js';
import type { UiBehaviorTracker } from '../../insights/UiBehavior.js';
import type { ScheduleService } from '../../schedules/service.js';
import type { EstimateAssumptions } from '../../core/options.js';

export const profileArg = z.string().min(1).max(32).optional();
export const PAGE_HELP = 'Tab id. Optional: left out, the tab this session used last (or the only tab it opened). Also "current", "opened" (the tab your last step opened), "active" (the tab shown in the window) or "url:<part of its address>".';
export const pageArg = z.union([z.number().int(), z.string().min(1).max(300)]).optional().describe(PAGE_HELP);
/** A page nobody needs later (#414). Its rules are in browser/hygiene/temporaryTabs.ts. */
export const temporaryArg = z.union([z.boolean(), z.number().min(1)]).optional().describe('For a page you need only now: true or minutes. Its tab closes by itself after that long without use (default 10), once your task is over.');
/** The caller's own time limit for one call (#154). */
export const deadlineFields = {
  deadlineMs: z.number().min(0).optional().describe('This whole call may take so many milliseconds. When they are over it fails with TIMEOUT and "dispatched" says what had been sent: none, part, all or unknown.'),
  deadlineAt: z.number().optional().describe('The same limit as a point in time, in milliseconds since 1970. Pass one of the two.')
};
export const changesField = z.boolean().optional().describe('false: do not look at the page again only to report what changed; the reply has no "changes". Default true, or what the connection asked for with ?changes=off or the X-Waymark-Changes header.');
export const onDialogField = z.enum(['accept', 'dismiss']).optional().describe('The answer to an alert, confirm or prompt this opens (a prompt gets promptText). Without it the call fails: UNEXPECTED_DIALOG.');
export const point = z.object({ x: z.number(), y: z.number() });
export const scalar = z.union([z.string(), z.number(), z.boolean()]);
// Loose, so that a misspelt key reaches the handler, which refuses it by name instead of dropping it.
const queryObject = z.looseObject({ selector: z.string().optional(), text: z.string().optional(), role: z.string().optional(), name: z.string().optional(), exact: z.boolean().optional(), frame: z.number().int().min(1).optional(), nth: z.number().int().min(0).optional() }).optional();
export const targetFields = {
  selector: z.string().optional(), text: z.string().optional(), role: z.string().optional(), name: z.string().optional(),
  exact: z.boolean().optional(), frame: z.number().int().min(1).optional(), nth: z.number().int().min(0).optional(),
  find: queryObject, target: queryObject
};
export const expectSchema = z.looseObject({ url: z.string().optional(), title: z.string().optional(), text: z.string().optional(), noText: z.string().optional(), selector: z.string().optional(), opened: z.boolean().optional(), timeoutMs: z.number().int().min(0).optional() }).optional();
export const readyWhenArg = z.union([
  z.string().min(1).max(300),
  z.object({
    selector: z.string().min(1).max(300).optional(),
    text: z.string().min(1).max(300).optional(),
    readable: z.boolean().optional(),
    timeoutMs: z.number().int().min(50).optional(),
  }),
]).optional();

export interface RequestExtra {
  sessionId?: string; signal?: AbortSignal; requestInfo?: { headers?: Record<string, string | string[] | undefined>; url?: URL };
  /** Sends a message with the answer to this request. */
  sendNotification?: (message: { method: 'notifications/tools/list_changed' }) => Promise<void>;
}
export type Wrap = (tool: string, handler: (args: any, actor: Actor, extra?: RequestExtra) => Promise<unknown>) =>
  (args: any, extra?: RequestExtra) => Promise<CallToolResult>;

/** This Waymark as a whole, as its console shows it (src/http/instanceDesk.ts). */
export interface InstanceDesk {
  status(): Promise<object>;
  space(): object;
  updates: { look(): Promise<object> };
  settings: { current(): Record<string, unknown>; change(body: Record<string, unknown>): void };
}

export interface ToolContext {
  server: Pick<McpServer, 'registerTool'>;
  runtime: BrowserRuntime;
  wrap: Wrap;
  tasks?: TaskStore;
  skills?: SkillStore;
  memory?: ProfileMemory;
  windows?: WindowPort;
  help?: HumanHelp;
  desktop?: boolean;
  /** The connection has the full list, which stays what it was: a tool that grew keeps its old form there. */
  fullList?: boolean;
  assumptions?: Partial<EstimateAssumptions>;
  behaviorTracker?: UiBehaviorTracker;
  /** Undefined where the schedule store could not be opened. */
  schedules?: () => ScheduleService | undefined;
  /** Undefined until the console is there. */
  instance?: InstanceDesk;
}
