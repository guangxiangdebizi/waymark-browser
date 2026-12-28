/**
 * A JSON schema without what a model reads on every turn and learns nothing from (#104, #184). Calls are checked against
 * the full zod schemas (src/mcp/server.ts), so nothing here decides what is accepted: the second name of a field, for
 * one, still works.
 */
export type Json = Record<string, unknown>;
export interface CompactOptions {
  /** The words for a description, given the ones in the tool's source. */
  describe: (text: string) => string;
  /** Keep how long a text may be. Nobody plans a call by it, and a call that is over is told the limit. */
  lengths?: boolean;
}

export const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** Second names, by the field they stand for (src/browser/perception/isolatedTarget.ts, src/browser/actions/actArgs.ts). */
const SECOND_NAMES: Readonly<Record<string, string>> = { target: 'find', position: 'offset' };

const saysNothing = (key: string, value: unknown, lengths: boolean) => key === '$schema'
  || (key === 'maximum' || key === 'minimum') && Math.abs(Number(value)) === Number.MAX_SAFE_INTEGER
  || key === 'propertyNames' && isObject(value) && Object.keys(value).length === 1 && value.type === 'string'
  // Any value may be under any other key: that is what leaving it out means.
  || key === 'additionalProperties' && isObject(value) && !Object.keys(value).length
  || !lengths && (key === 'minLength' || key === 'maxLength');

/** Which values a schema word is about; the words that are not here, such as enum, are about any. */
const ABOUT: Readonly<Record<string, string>> = {
  minLength: 'string', maxLength: 'string', pattern: 'string', format: 'string', items: 'array', minItems: 'array', maxItems: 'array',
  properties: 'object', required: 'object', additionalProperties: 'object', minimum: 'number', maximum: 'number', exclusiveMinimum: 'number'
};
const family = (type: unknown) => type === 'integer' ? 'number' : type;

/** `anyOf` of plain types as one schema with a list of types, when each word in it is about one of them only. */
function mergeTypes(schema: Json): Json {
  const { anyOf, ...rest } = schema;
  if (!Array.isArray(anyOf) || 'type' in rest || !anyOf.every(isObject)) return schema;
  const families = anyOf.map(part => family(part.type));
  const plain = anyOf.every((part, at) => typeof part.type === 'string' && families.indexOf(families[at]) === at
    && Object.keys(part).every(key => key === 'type' || ABOUT[key] === families[at]));
  return plain ? { ...rest, ...Object.assign({}, ...anyOf), type: anyOf.map(part => part.type) } : schema;
}

/** The two numbers of a point, where the description says {x, y} already. */
export function pointInWords(schema: Json): Json {
  const { properties, required, ...rest } = schema;
  const point = isObject(properties) && Object.keys(properties).join() === 'x,y' && Object.values(properties).every(field => isObject(field) && field.type === 'number');
  return point && typeof schema.description === 'string' && schema.description.includes('{x, y}') ? rest : schema;
}

export function compactSchema(schema: Json, options: CompactOptions): Json {
  const visit = (value: unknown): unknown => Array.isArray(value) ? value.map(visit) : isObject(value) ? compactSchema(value, options) : value;
  return withoutEmpty(mergeTypes(Object.fromEntries(Object.entries(schema).filter(([key, value]) => !saysNothing(key, value, options.lengths ?? false)).map(([key, value]) => {
    // Under `properties` the keys are the caller's field names, not schema words.
    if (key === 'properties' && isObject(value)) {
      const second = (name: string) => Object.hasOwn(SECOND_NAMES, name) && Object.hasOwn(value, SECOND_NAMES[name]);
      return [key, Object.fromEntries(Object.entries(value).filter(([name]) => !second(name)).map(([name, field]) => [name, visit(field)]))];
    }
    return [key, key === 'description' && typeof value === 'string' ? options.describe(value) : visit(value)];
  }))));
}

/** An object beside other types, whose parts are told in words, has no list of them. */
function withoutEmpty(schema: Json): Json {
  const { properties, ...rest } = schema;
  return Array.isArray(schema.type) && isObject(properties) && !Object.keys(properties).length ? rest : schema;
}
