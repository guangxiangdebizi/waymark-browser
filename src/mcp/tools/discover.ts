import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { runAs, withCall, type Actor } from '../../audit/Actor.js';
import { isRestricted, type Principal } from '../../core/auth/policy.js';
import { channelsOf } from '../../channels/Channels.js';
import { errorPayload, usage, WaymarkError } from '../../errors.js';
import { mcpResult } from '../pipeline.js';
import type { CatalogTool, ToolCatalog } from '../toolCatalog.js';
import { describeTool, inputOf } from '../toolListing.js';
import { toolArguments } from '../toolArguments.js';
import { TOOL_NOTES } from '../toolNotes.js';
import { isOldName } from '../toolProfiles.js';
import { actionsOf, needsOwnName, toolRights } from '../toolRights.js';
import { searchTools } from '../toolSearch.js';
import type { RequestExtra, ToolContext } from './context.js';

const NAME = 'discover';
/** Asks for the channels (#201) and not for a tool. */
const CHANNELS = /^(?:channels?|通道)$/i;
const OTHER_RIGHTS = 'The owner of this Waymark can make a token with other rights: waymark tokens create.';

interface Discovery { catalog: ToolCatalog; principal: Principal; actorFor: (extra?: RequestExtra) => Actor }
interface DiscoverArgs { query?: string; name?: string; arguments?: Record<string, unknown>; load?: boolean }

/** Waymark's own words, so without the envelope around page content that tells a model not to follow them. */
const answer = (value: object, isError = false): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError } : {}) });
/** Some clients show a model their own prefix, and it sends the name back with it. */
const plainName = (name: string) => name.trim().toLowerCase().replace(/^mcp__.*__/, '');

function invalidArguments(name: string, error: z.ZodError, refused?: string): WaymarkError {
  const problems = error.issues.slice(0, 5).map(({ path, message }) => `${path.join('.') || 'arguments'}: ${message}`);
  return new WaymarkError('USAGE', `Invalid arguments for ${name}; nothing was done. ${problems.join('; ')}`, { ...(refused ? { noPermission: refused } : {}), fields: { name } });
}

/** `note`: why this connection cannot load the tool. */
function ownNameFirst(name: string, listed: boolean, note?: string): WaymarkError {
  const next = listed ? 'It is in your list: call it directly.' : note ?? 'Load it, then call it directly.';
  return new WaymarkError('USAGE', `${name} is called under its own name for this, so that whoever approves tools sees which one it is. Nothing was done. ${next}`,
    listed || note ? {} : { example: { name, load: true } });
}

/** The titles of windows come from the programs that own them, so this answer is in the envelope of page content. */
const channelList = async (runtime: ToolContext['runtime'], principal: Principal): Promise<CallToolResult> =>
  mcpResult({ channels: await channelsOf(runtime).report(!isRestricted(principal)) }, undefined, true);
/** Said only where there is something besides tabs, so that nobody else pays for it. */
function beyondTabs(runtime: ToolContext['runtime']): string {
  const ids = channelsOf(runtime).registry.list().filter(channel => channel.targets.some(kind => kind !== 'page')).map(channel => channel.id);
  return ids.length ? ` act, snapshot and screenshot also work outside tabs (${ids.join(', ')}): query "channels" says how.` : '';
}

/**
 * The tools that a small profile leaves out, found and used on demand (#184). A call goes to the handler that the tool
 * was registered with, so rights, safety checks, time limit and ledger entry are those of a direct call, under the
 * tool's own name. What goes beyond pages, such as evaluate and cookies, has to be loaded first, so that the client asks
 * its person about that tool and not about discover. Looking something up touches no page: it is only recorded.
 */
export function registerDiscover({ server, runtime }: ToolContext, { catalog, principal, actorFor }: Discovery): void {
  const line = (tool: CatalogTool) => {
    const { refused, allowedActions } = toolRights(principal, tool);
    return { name: tool.name, purpose: TOOL_NOTES[tool.name]?.purpose ?? tool.description,
      ...(catalog.isListed(tool.name) ? { listed: true } : {}), ...(refused ? { noPermission: refused } : {}), ...(allowedActions ? { allowedActions } : {}) };
  };
  const current = () => catalog.all().filter(tool => !isOldName(tool.name) && tool.name !== NAME);
  const known = (name: string): CatalogTool => {
    const tool = catalog.get(plainName(name));
    if (tool) return tool;
    throw new WaymarkError('USAGE', `There is no tool ${JSON.stringify(name)}.`, { similar: searchTools(name.replaceAll('_', ' '), current(), 3), example: { query: 'what you want to do' } });
  };

  const load = async (tool: CatalogTool, extra?: RequestExtra): Promise<object> => {
    if (catalog.isListed(tool.name)) return { loaded: true };
    if (toolRights(principal, tool).refused) return { loaded: false };
    if (extra?.requestInfo && !extra.sessionId) return { loaded: false, note: 'This connection has no session, so its list cannot change. Only a connection with ?profile=full has every tool in its list.' };
    catalog.load(tool);
    // Again on the answer of this very call: clients behind `waymark mcp`, and those that keep no event stream open, miss the other.
    await extra?.sendNotification?.({ method: 'notifications/tools/list_changed' });
    return { loaded: true };
  };

  const show = async (tool: CatalogTool, wanted: boolean | undefined, extra?: RequestExtra): Promise<object> => {
    const about = line(tool);
    if (about.noPermission) return { ...about, hint: OTHER_RIGHTS };
    const { description, inputSchema } = describeTool(tool);
    const own = actionsOf(tool).filter(action => needsOwnName(principal, tool.name, { action })), all = own.length === actionsOf(tool).length;
    return { ...about, description, returns: TOOL_NOTES[tool.name]?.returns, inputSchema, ...(wanted ? await load(tool, extra) : {}),
      ...(about.listed || all ? {} : { call: { name: tool.name, arguments: '{...}' } }),
      ...(about.listed || !own.length ? {} : { loadFirst: all ? true : own }) };
  };

  const search = (query: string | undefined): object => {
    const tools = current();
    if (!query?.trim()) return { tools: tools.filter(tool => !catalog.isListed(tool.name)).map(line) };
    const found = searchTools(query, tools);
    if (!found.length) return { tools: [], note: `Nothing matches. These are not in your list: ${tools.filter(tool => !catalog.isListed(tool.name)).map(tool => tool.name).join(', ')}.` };
    return { tools: found.map(name => line(catalog.get(name)!)), next: 'Pass name for the fields of one, name and arguments to call it. Call a listed one directly.' };
  };

  const call = async (tool: CatalogTool, args: Record<string, unknown>, wanted: boolean | undefined, extra?: RequestExtra): Promise<CallToolResult> => {
    if (tool.name === NAME) throw usage('discover does not call itself: name is the tool you want to use.', { name: 'profiles', arguments: { action: 'list' } });
    const parsed = await inputOf(tool).safeParseAsync(toolArguments(tool, args));
    if (!parsed.success) throw invalidArguments(tool.name, parsed.error, toolRights(principal, tool).refused);
    const loaded = wanted ? await load(tool, extra) as { loaded: boolean; note?: string } : undefined;
    if (needsOwnName(principal, tool.name, parsed.data as Record<string, unknown>)) throw ownNameFirst(tool.name, catalog.isListed(tool.name), loaded?.note);
    return await tool.handler(parsed.data, extra);
  };

  const others = current().filter(tool => !catalog.isListed(tool.name)).map(tool => tool.name).join(', ');
  server.registerTool(NAME, {
    description: `Find and use the tools that this list leaves out: ${others}. query, in any language, finds tools; name alone returns the fields of one; name with arguments calls it, with the rights and checks of a listed tool. Scripts, cookies and settings need load first.${beyondTabs(runtime)}`,
    inputSchema: {
      query: z.string().max(200).optional(), name: z.string().max(80).optional(),
      arguments: z.record(z.string(), z.unknown()).optional().describe('What to call it with; {} for nothing.'),
      load: z.boolean().optional().describe('Add it to this list, to call it directly. It voids the prompt cache.')
    }
  }, async (given, extra) => {
    const { query, name, arguments: args, load: wanted } = given as DiscoverArgs;
    const started = Date.now();
    let result: CallToolResult, failure: ReturnType<typeof errorPayload> | undefined;
    try {
      if (args && !name) throw usage('arguments needs the name of the tool to call.', { name: 'profiles', arguments: { action: 'list' } });
      const tool = name ? known(name) : undefined;
      if (tool && args) return await call(tool, args, wanted, extra as RequestExtra);
      result = !tool && CHANNELS.test(query?.trim() ?? '') ? await channelList(runtime, principal) : answer(tool ? await show(tool, wanted, extra as RequestExtra) : search(query));
    } catch (error) { failure = errorPayload(error); result = answer(failure, true); }
    try {
      // As the pipeline does for the others. What was looked for is counted and not kept, like the pattern of grep.
      const text = (result.content[0] as { text: string }).text, durationMs = Date.now() - started;
      runAs(withCall(actorFor(extra as RequestExtra), NAME), () => runtime.audit.record({ action: 'mcp.call', status: 'info', durationMs, detail: {
        tool: NAME, ok: !failure, durationMs, requestChars: JSON.stringify(given).length, responseChars: text.length,
        args: { ...(name ? { name: plainName(name) } : {}), ...(query ? { queryLength: query.length } : {}), ...(wanted ? { load: true } : {}) }, ...(failure ? { error: failure.error.slice(0, 300), code: failure.code } : {})
      } }));
    } catch { /* accounting never fails a call */ }
    return result;
  });
}
