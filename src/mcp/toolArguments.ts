import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, type CallToolRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { errorPayload, usage } from '../errors.js';
import { mcpResult } from './pipeline.js';
import type { ToolCatalog } from './toolCatalog.js';
import { inputOf, type ListedTool } from './toolListing.js';

export const runExamples = [{ action: 'run', id: 'schedule-id' }, { action: 'run', plan: { recipe: { id: 'watch.hot-lists', inputs: {} } } }];
const destinations = new Map<string, Record<string, string>>([
  // plan is a loose record shared by many actions. The action handler validates its private shape.
  ['schedules.collected', Object.fromEntries(['kind', 'text', 'of', 'since', 'limit'].map(key => [key, 'plan.' + key]))],
  ['schedules.run', { recipe: 'plan.recipe.id', inputs: 'plan.recipe.inputs', again: 'plan.recipe.again', limitMinutes: 'plan.limitMinutes' }],
  ['plugins.plaza_search', { query: 'name' }],
  ['profiles.retire', { name: 'profile' }]
]);

/**
 * Arguments that a released version knew and this one has no use for. A program that was written for that version goes on
 * working after an update: the argument is left out and the answer says so. Whoever takes a name out of a tool adds it
 * here (tests/tool_arguments.test.ts holds the list against the names there have been).
 */
export const RETIRED: ReadonlyMap<string, readonly string[]> = new Map([['snapshot', ['mode', 'depth']]]);

/** Follow object fields through optional, array and union schemas, on the error path only. */
function nested(tool: ListedTool) {
  const paths = new Map<string, string>();
  function visit(schema: z.core.JSONSchema.JSONSchema, prefix: string): void {
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (prefix && !paths.has(key)) paths.set(key, prefix + key);
      if (typeof child === 'object') visit(child, prefix + key + '.');
    }
    for (const item of [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])]) {
      if (typeof item === 'object') visit(item, prefix);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) visit(schema.items, prefix);
  }
  visit(z.toJSONSchema(inputOf(tool), { io: 'input' }), '');
  return paths;
}

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const c of a) {
    const next = [row[0] + 1];
    for (let i = 0; i < b.length; i++) next.push(Math.min(next[i] + 1, row[i + 1] + 1, row[i] + Number(c !== b[i])));
    row = next;
  }
  return row[b.length];
}

function nearest(key: string, names: string[]) {
  let best = '', score = Infinity;
  for (const name of names) {
    if (Math.abs(key.length - name.length) >= score) continue;
    const d = distance(key.toLowerCase(), name.toLowerCase());
    if (d < score) { best = name; score = d; }
  }
  const length = Math.max(key.length, best.length);
  return score <= 2 || score * 3 <= length || (key && (best.includes(key) || key.includes(best))) ? best : '';
}

/** Check names before the SDK removes them. Never echo a supplied value into a usage error. */
export function toolArguments(tool: ListedTool, args: Record<string, unknown>) {
  const { name, inputSchema } = tool;
  const shape = inputSchema instanceof z.ZodObject ? inputSchema.shape : inputSchema ?? {};
  const { _meta, ...given } = args;
  for (const key of RETIRED.get(name) ?? []) delete given[key];
  const extra = Object.keys(given).filter(key => !Object.hasOwn(shape, key));
  // act has a stronger refusal for attempts to grant one's own confirmation.
  if (!extra.length || (name === 'act' && extra.some(key => ['confirmed', 'skipSafety', 'bypassSafety'].includes(key)))) return given;
  const known = Object.keys(shape);
  const action = name + '.' + (typeof given.action === 'string' ? given.action : '');
  const hints = destinations.get(action) ?? {};
  const inside = nested(tool);
  if (name === 'act') inside.set('action', 'kind');
  const explain = extra.map(key => {
    const use = Object.hasOwn(hints, key) ? hints[key] : inside.get(key) ?? nearest(key, known);
    return JSON.stringify(key) + (use ? ' (try ' + use + ')' : '');
  });
  const hint = name === 'act' ? 'For a point use offset (inside the target) or at (in the viewport). ' : '';
  throw usage('Unknown ' + name + ' argument(s) ' + explain.join(', ') + '; nothing was done. ' + hint +
    'Accepted: ' + (known.join(', ') || 'none') + '.', action === 'schedules.run' ? runExamples : undefined);
}

/**
 * The SDK installs a single tools/call handler at first registration. Decorate that registration, not the
 * tool schemas: this preserves SDK input limits, required fields, output checks and the cached tool list.
 */
export function checkToolNames({ server }: McpServer, catalog: ToolCatalog): void {
  const register = server.setRequestHandler.bind(server);
  server.setRequestHandler = (schema, handle) => {
    if (!Object.is(schema, CallToolRequestSchema)) return register(schema, handle);
    server.setRequestHandler = register;
    register(schema, (request, extra) => {
      const { params } = request as CallToolRequest;
      const tool = catalog.get(params.name), gone = (RETIRED.get(params.name) ?? []).filter(key => params.arguments && Object.hasOwn(params.arguments, key));
      if (tool && catalog.isListed(tool.name) && params.arguments) {
        try { params.arguments = toolArguments(tool, params.arguments); }
        catch (error) { return { ...mcpResult(errorPayload(error)), isError: true }; }
      }
      const answer = handle(request, extra);
      if (!gone.length) return answer;
      // After the answer itself, which programs read as they always did.
      const note = { type: 'text' as const, text: `Note: ${params.name} no longer has ${gone.join(' and ')}; the call was made without.` };
      return Promise.resolve(answer).then(result => 'content' in result && Array.isArray(result.content) ? { ...result, content: [...result.content, note] } : result);
    });
  };
}
