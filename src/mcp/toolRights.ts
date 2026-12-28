import { z } from 'zod';
import { authorize, type Principal, type Scope } from '../core/auth/policy.js';
import { toolNeed } from '../core/auth/toolPolicy.js';
import { inputOf, type ListedTool } from './toolListing.js';

/** What a person may allow `discover` for once and for all: looking at pages and working on them. */
const SHARED_NAME: readonly Scope[] = ['read', 'act'];

/**
 * Whether a call has to be made under the tool's own name. A client asks its person about names, so one that allowed
 * `discover` for good would have allowed scripts in pages, cookies and the settings of Waymark without a word about them.
 * Not so for what the token may not do at all: that call is refused in the words of a direct one.
 */
export function needsOwnName(principal: Principal, tool: string, args: Record<string, unknown> = {}): boolean {
  const need = toolNeed(tool, typeof args.action === 'string' ? args.action : undefined, args);
  return need.scope !== undefined && !SHARED_NAME.includes(need.scope) && authorize(principal, need).ok;
}

export interface ToolRights {
  /** Why no call of this tool would be let through. */
  refused?: string;
  /** Set when a token may use some of the actions only. */
  allowedActions?: string[];
}

/** The actions a tool has; one that has none is a single, nameless action. */
export function actionsOf(tool: ListedTool): Array<string | undefined> {
  const { properties } = z.toJSONSchema(inputOf(tool), { io: 'input' }) as { properties?: { action?: { enum?: string[] } } };
  return properties?.action?.enum ?? [undefined];
}

/**
 * What a token may do with a tool, asked of the same table that decides each call (src/core/auth/toolPolicy.ts). It is
 * for saying so beforehand: the call itself is still checked in src/mcp/pipeline.ts, the profile of the tab included.
 */
export function toolRights(principal: Principal, tool: ListedTool): ToolRights {
  const actions = actionsOf(tool);
  const verdicts = actions.map(action => ({ action, verdict: authorize(principal, toolNeed(tool.name, action)) }));
  const allowed = verdicts.filter(({ verdict }) => verdict.ok), refusal = verdicts.find(({ verdict }) => !verdict.ok)?.verdict;
  if (!refusal || refusal.ok) return {};
  return allowed.length ? { allowedActions: allowed.map(({ action }) => action!) } : { refused: refusal.reason };
}
