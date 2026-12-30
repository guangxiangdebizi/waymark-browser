import type { Answer, Ask, Call, Connection, ModelEvent, Result, Stop, ToolSpec, Usage } from '../types.js';

/** What a protocol has to know; everything around it (waiting, stopping, asking again, errors) is in ask.ts. */
export interface Protocol {
  path: string;
  headers(connection: Connection): Record<string, string>;
  body(ask: Ask): Record<string, unknown>;
  /** Reads the pieces of one answer; an `end` is its last event. A refusal in the middle is thrown by `refused`. */
  read(pieces: AsyncIterable<{ event?: string; piece: Record<string, unknown> }>, ask: Ask, refused: (piece: unknown) => Error): AsyncGenerator<ModelEvent>;
}

export type Node = Record<string, unknown>;
export const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);
export const textOf = (value: unknown): string => typeof value === 'string' ? value : '';
export const countOf = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;

export const bearer = ({ key }: Connection): Record<string, string> => key ? { authorization: `Bearer ${key}` } : {};

/** Arguments come as a text of JSON, as an object, or not at all when there are none. */
export function callOf(id: string, name: string, input: unknown): Call {
  if (isNode(input)) return { id, name, input };
  const text = textOf(input).trim();
  if (!text) return { id, name, input: {} };
  try {
    let read: unknown = JSON.parse(text);
    if (typeof read === 'string') read = JSON.parse(read) as unknown;
    if (isNode(read)) return { id, name, input: read };
  } catch { /* told to the model as broken */ }
  return { id, name, input: {}, broken: text };
}

/** An answer of the same model at the same provider goes back word for word; another one gets what was said and done. */
export const rawFor = (answer: Answer, ask: Ask): unknown =>
  answer.raw?.api === ask.connection.api && answer.raw.model === ask.model && answer.raw.provider === ask.connection.provider ? answer.raw.body : undefined;

/** Arguments as they go back. Many servers read them again and refuse the whole conversation for ever when they cannot, so what was unreadable is empty there; its result says what came. */
export const argumentsOf = ({ input, broken }: Call): string => broken === undefined ? JSON.stringify(input) : '{}';

/** A provider that finds a call without its result refuses the whole conversation, so none is ever missing. By their place first: some servers give two calls of one answer the same id. */
export function resultsFor(answer: Answer, next: readonly Result[] | undefined): Result[] {
  return answer.calls.map((call, i) => (next?.[i]?.id === call.id ? next[i] : next?.find(({ id }) => id === call.id)) ?? { id: call.id, name: call.name, text: 'This was not run.', failed: true });
}

/** The stop as it is meant. Servers say `stop` although they call a tool, and the other way round. */
export const stopOf = (said: Stop, calls: readonly Call[]): Stop => said === 'calls' && !calls.length ? 'done' : said === 'done' && calls.length ? 'calls' : said;

export function answered(ask: Ask, text: string, calls: Call[], body: unknown, stop: Stop, usage: Usage | undefined): ModelEvent {
  // Cut off before its arguments began, a call looks like one that needs none.
  const last = calls.at(-1);
  if (stop === 'length' && last && !Object.keys(last.input).length) last.broken ??= '';
  return { type: 'end', stop: stopOf(stop, calls), ...usage && { usage }, answer: { role: 'assistant', text, calls, raw: { api: ask.connection.api, model: ask.model, provider: ask.connection.provider, body } } };
}

/** Some models are given their tools in a dialect without these words, and refuse a schema that has them. */
const NOT_EVERYWHERE = new Set(['$schema', '$id', '$comment', 'additionalProperties', 'patternProperties', 'unevaluatedProperties', 'exclusiveMinimum', 'exclusiveMaximum', 'propertyNames', 'default', 'examples', 'title']);

/** A schema in the words all of them understand. What is lost is checked by the tool itself, which says what was wrong. */
export function plainSchema(schema: unknown, root: Node | undefined = isNode(schema) ? schema : undefined, depth = 0): Node {
  if (!isNode(schema) || depth > 20) return {};
  if (typeof schema.$ref === 'string') {
    const target = schema.$ref.replace(/^#\/?/, '').split('/').filter(Boolean).reduce<unknown>((at, name) => isNode(at) ? at[name] : undefined, root);
    // A part that holds itself is written out a few times and then left open.
    return depth > 8 ? {} : { ...plainSchema(target, root, depth + 1), ...schema.description ? { description: schema.description } : {} };
  }
  const out: Node = {};
  for (const [name, value] of Object.entries(schema)) {
    if (NOT_EVERYWHERE.has(name) || name === '$defs' || name === 'definitions') continue;
    if (name === 'properties' && isNode(value)) out.properties = Object.fromEntries(Object.entries(value).map(([key, one]) => [key, plainSchema(one, root, depth + 1)]));
    else if (name === 'items') out.items = plainSchema(Array.isArray(value) ? value[0] : value, root, depth + 1);
    else if ((name === 'oneOf' || name === 'anyOf' || name === 'allOf') && Array.isArray(value)) out[name === 'oneOf' ? 'anyOf' : name] = value.map(one => plainSchema(one, root, depth + 1));
    else if (name === 'const') out.enum = [value];
    else if (name === 'type' && Array.isArray(value)) { const kinds = value.filter(kind => kind !== 'null'); if (kinds.length === 1) out.type = kinds[0]; else out.anyOf = kinds.map(kind => ({ type: kind })); }
    else out[name] = value;
  }
  if (isNode(out.properties) && !out.type) out.type = 'object';
  return out;
}
export const parametersOf = (tool: ToolSpec): Node => ({ type: 'object', properties: {}, ...plainSchema(tool.inputSchema) });
