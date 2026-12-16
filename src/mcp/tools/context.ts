import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import type { Actor } from '../../audit/Actor.js';
import type { TaskStore } from '../../tasks/TaskStore.js';
import type { SkillStore } from '../../tasks/skills.js';
import type { WindowPort } from '../../browser/WindowPort.js';
import type { HumanHelp } from '../../tasks/HumanHelp.js';
import type { UiBehaviorTracker } from '../../insights/UiBehavior.js';
import type { EstimateAssumptions } from '../../core/options.js';

export const profileArg = z.string().min(1).max(32).optional();
export const pageArg = z.union([z.number().int(), z.string().min(1).max(300)]).optional()
  .describe('Tab id. Optional: left out, the tab this session used last (or the only tab it opened). Also "current", "opened" (the tab your last step opened), "active" (the tab shown in the window) or "url:<part of its address>".');
export const point = z.object({ x: z.number(), y: z.number() });
export const scalar = z.union([z.string(), z.number(), z.boolean()]);
const queryObject = z.object({ selector: z.string().optional(), text: z.string().optional(), role: z.string().optional(), name: z.string().optional(), exact: z.boolean().optional(), frame: z.number().int().min(1).optional(), nth: z.number().int().min(0).optional() }).optional();
export const targetFields = {
  selector: z.string().optional(), text: z.string().optional(), role: z.string().optional(), name: z.string().optional(),
  exact: z.boolean().optional(), frame: z.number().int().min(1).optional(), nth: z.number().int().min(0).optional(),
  find: queryObject, target: queryObject
};
export const expectSchema = z.object({ url: z.string().optional(), title: z.string().optional(), text: z.string().optional(), noText: z.string().optional(), selector: z.string().optional(), opened: z.boolean().optional(), timeoutMs: z.number().int().min(0).max(30000).optional() }).optional();
export const readyWhenArg = z.union([
  z.string().min(1).max(300),
  z.object({
    selector: z.string().min(1).max(300).optional(),
    text: z.string().min(1).max(300).optional(),
    readable: z.boolean().optional(),
    timeoutMs: z.number().int().min(50).max(60000).optional(),
  }),
]).optional();

export interface RequestExtra { sessionId?: string; signal?: AbortSignal; requestInfo?: { headers?: Record<string, string | string[] | undefined>; url?: URL } }
export type Wrap = (tool: string, handler: (args: any, actor: Actor, extra?: RequestExtra) => Promise<unknown>) =>
  (args: any, extra?: RequestExtra) => Promise<CallToolResult>;

export interface ToolContext {
  server: McpServer;
  runtime: BrowserRuntime;
  wrap: Wrap;
  tasks?: TaskStore;
  skills?: SkillStore;
  windows?: WindowPort;
  help?: HumanHelp;
  desktop?: boolean;
  assumptions?: Partial<EstimateAssumptions>;
  behaviorTracker?: UiBehaviorTracker;
}
