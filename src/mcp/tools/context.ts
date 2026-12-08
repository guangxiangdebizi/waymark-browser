import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import type { Actor } from '../../audit/Actor.js';
import type { TaskStore } from '../../tasks/TaskStore.js';
import type { SkillStore } from '../../tasks/skills.js';
import type { WindowPort } from '../../browser/WindowPort.js';

export const pageArg = z.union([z.number().int(), z.string().min(1).max(300)]).optional()
  .describe('Tab id or current, opened, active, url:<fragment>. Omit for your current tab.');

export type Wrap = (tool: string, handler: (args: any, actor: Actor) => Promise<unknown>) =>
  (args: any) => Promise<CallToolResult>;

export interface ToolContext {
  server: McpServer;
  runtime: BrowserRuntime;
  wrap: Wrap;
  tasks?: TaskStore;
  skills?: SkillStore;
  windows?: WindowPort;
}
