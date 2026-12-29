import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { QUERY_KEYS } from '../browser/actions/actArgs.js';
import { compactSchema, isObject, pointInWords, type Json } from './compactSchema.js';
import { CONCISE } from './conciseWording.js';

/**
 * The tool list of the small profiles (#104, #184). What several tools share is explained once, in the tool most calls
 * go to, and the others point there; the rest is as short as it can be without saying less. Calls are checked against
 * the full schemas, so whatever worked with the full list works here.
 */
export interface ListedTool { name: string; description?: string; inputSchema?: z.ZodType | z.ZodRawShape }

/** The tool that has the shared fields in full. It comes first, so that a reader has met them. */
const HOME = 'act';
/**
 * Fields that only say in another way what the rest of the tool says: `find` takes the query as one object, and
 * {for, value} is the older form of wait. deadlineAt is deadlineMs as a time, and opening an address
 * with conditions is what navigate is for. They are accepted,
 * and discover shows them.
 */
const OTHER_WAYS: Readonly<Record<string, readonly string[]>> = {
  batch: ['deadlineAt'], navigate: ['deadlineAt'], scripts: ['deadlineAt'], upload: [...QUERY_KEYS, 'deadlineAt'], download: [...QUERY_KEYS, 'deadlineAt'],
  wait: ['for', 'value', 'deadlineAt'], read: ['readyWhen', 'readinessMs', 'requestedUrl', 'newTab', 'reuseTab', 'keepOnError']
};
/** Fields few agents need: of an action that the description names, or one that the reply names to who needs it (staysHint). */
const RARE: Readonly<Record<string, readonly string[]>> = { download: ['rows', 'title', 'format'], tabs: ['temporary'], navigate: ['temporary'], read: ['temporary'] };
/** What the list leaves out and discover shows. */
export const otherWays = (tool: string): readonly string[] => [OTHER_WAYS, RARE].flatMap(table => Object.hasOwn(table, tool) ? table[tool] : []);
/** A pointer has to save this many characters, or the reader is sent elsewhere for nothing. */
const WORTH_POINTING = 20;

export const inputOf = ({ inputSchema = {} }: ListedTool): z.ZodType => inputSchema instanceof z.ZodType ? inputSchema : z.object(inputSchema);
const chars = (value: unknown) => JSON.stringify(value).length;
const fieldsOf = (schema: Json): Json => isObject(schema.properties) ? schema.properties : {};
const withoutWords = (field: unknown) => isObject(field) ? JSON.stringify({ ...field, description: undefined }) : undefined;

/** A nested object whose fields are those of `fields` names them instead of defining them again. */
function nameFields(schema: Json, fields: Json, whose: string): Json {
  const own = fieldsOf(schema);
  const same = Object.keys(own).filter(name => Object.hasOwn(fields, name) && withoutWords(own[name]) === withoutWords(fields[name]));
  if (same.length < 5) return schema;
  const others = Object.keys(fields).filter(name => !same.includes(name));
  const words = same.length > 10 ? `all ${whose} fields except ${others.join(', ')}` : `${whose} fields ${same.join(', ')}`;
  const { properties, ...rest } = schema;
  const left = Object.fromEntries(Object.entries(own).filter(([name]) => !same.includes(name)));
  return { ...rest, description: `${words[0].toUpperCase()}${words.slice(1)}.`, ...(Object.keys(left).length ? { properties: left } : {}) };
}

/** The shared fields met so far, by name and content, and the tool that has them. */
class Shared {
  private readonly met = new Map<string, string>();
  home: Json = {};

  field(tool: string, name: string, field: unknown): unknown {
    if (!isObject(field)) return field;
    const key = `${name} ${JSON.stringify(field)}`, first = this.met.get(key);
    if (first === undefined) { this.met.set(key, tool); return field; }
    const pointer = { description: `As for ${first}.`, type: field.type };
    return field.type !== undefined && chars(field) - chars(pointer) >= WORTH_POINTING ? pointer : field;
  }
}

/** `change` for every object in a field, outermost first, so that each is compared as it was made. */
function each(value: unknown, change: (schema: Json) => Json): unknown {
  if (Array.isArray(value)) return value.map(item => each(item, change));
  return isObject(value) ? Object.fromEntries(Object.entries(change(value)).map(([key, item]) => [key, each(item, change)])) : value;
}

function compactTool(tool: ListedTool, shared: Shared, inList: boolean): Tool {
  const { name, description } = tool;
  const full = z.toJSONSchema(inputOf(tool), { target: 'draft-7', io: 'input' }) as Json;
  const schema = compactSchema(full, { describe: text => CONCISE[text] ?? text, lengths: !inList });
  const other = inList ? otherWays(name) : [];
  const fields = Object.fromEntries(Object.entries(fieldsOf(schema)).filter(([key]) => !other.includes(key)));
  if (name === HOME) shared.home = fields;
  const properties = Object.fromEntries(Object.entries(fields).map(([key, field]) => {
    const named = each(field, part => nameFields(nameFields(part, fields, 'this tool\'s'), shared.home, `the ${HOME} tool's`));
    return [key, shared.field(name, key, each(named, pointInWords))];
  }));
  return { name, ...(description ? { description: CONCISE[description] ?? description } : {}), inputSchema: { ...schema, properties } as Tool['inputSchema'] };
}

export function compactTools(tools: readonly ListedTool[]): Tool[] {
  const shared = new Shared();
  return [...tools].sort((a, b) => Number(b.name === HOME) - Number(a.name === HOME)).map(tool => compactTool(tool, shared, true));
}

/** One tool by itself: every field in full, pointing to no other tool. */
export const describeTool = (tool: ListedTool): Tool => compactTool(tool, new Shared(), false);

/** Answer tools/list from this; the SDK's own list, set when the first tool was registered, is replaced. */
export function listCompactly(server: McpServer, tools: readonly ListedTool[]): void {
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: compactTools(tools) }));
}
