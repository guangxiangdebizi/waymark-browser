import { createHash } from 'node:crypto';
import type { ArmSpec } from './arms.js';
import { BATCH_MAX_STEPS, PROTOCOL_SHA256 } from './protocol.js';

/**
 * Declarative tool catalogue. Every tool, parameter and description sentence states the arm flag it depends on;
 * `toolsFor(arm)` filters the catalogue. The planning prompt is shared; the tool list differs per arm and is billed
 * in full with every request.
 */

export type JsonSchema = Record<string, unknown>;
export interface ToolSchema { name: string; description: string; parameters: JsonSchema }

type When = (arm: ArmSpec) => boolean;
interface Sentence { text: string; when?: When }
interface ParamDef { name: string; schema: JsonSchema; when?: When; required?: boolean }
interface ToolDef { name: string; when?: When; sentences: Sentence[]; params: ParamDef[] }

const compact: When = arm => arm.observation === 'compact';
const fullAx: When = arm => arm.observation === 'full-ax';
const delta: When = arm => arm.delta;
const conditional: When = arm => arm.conditionalRead;
const direct: When = arm => arm.directTarget;
const expectOn: When = arm => arm.inlineExpect;

export const SYSTEM_PROMPT = [
  'You operate a web browser through tools to complete one task for a user.',
  'Stay on the site the task names. Observe the page when you need to, act precisely, and check the result before you finish.',
  'Call exactly one tool per reply; a reply with several tool calls is refused as a whole.',
  'Every action changes the real page: never submit or save the same thing twice.',
  'When the task is complete, call done with status "completed" (put the answer in answer when the task asks a question).',
  'If the task cannot be completed, call done with status "gave_up".'
].join(' ');

const expectSchema: JsonSchema = {
  type: 'object',
  description: 'Post-condition checked after the action: one or more of text (visible text appears), noText, url (address contains, or /regex/), selector (visible); timeoutMs (default 3000).',
  properties: { text: { type: 'string' }, noText: { type: 'string' }, url: { type: 'string' }, selector: { type: 'string' }, timeoutMs: { type: 'integer', minimum: 0, maximum: 30000 } },
  additionalProperties: false
};

const targetParams: ParamDef[] = [
  { name: 'ref', schema: { type: 'string', description: 'Element ref from the latest snapshot, e.g. "e12".' } },
  { name: 'role', schema: { type: 'string', description: 'Direct target: ARIA role, e.g. "button", "link", "textbox", "checkbox", "radio".' }, when: direct },
  { name: 'name', schema: { type: 'string', description: 'Direct target: accessible name (label or text).' }, when: direct },
  { name: 'text', schema: { type: 'string', description: 'Direct target: visible text of the element.' }, when: direct },
  { name: 'selector', schema: { type: 'string', description: 'Direct target: CSS selector.' }, when: direct },
  { name: 'exact', schema: { type: 'boolean', description: 'Direct target: match name/text exactly.' }, when: direct },
  { name: 'nth', schema: { type: 'integer', minimum: 0, description: 'Direct target: pick the nth match (0-based) when several elements match.' }, when: direct }
];

const actionParams: ParamDef[] = [
  ...targetParams,
  { name: 'value', schema: { type: 'string', description: 'fill/type: the text of one field; fill on a checkbox or radio: "true" or "false"; select: the option label.' } },
  { name: 'key', schema: { type: 'string', description: 'press: the key, e.g. "Enter".' } },
  { name: 'expect', schema: expectSchema, when: expectOn }
];

const ACT_KINDS = ['click', 'fill', 'select', 'type', 'press', 'hover', 'scroll'];
const STEP_KINDS = [...ACT_KINDS, 'wait', 'navigate'];

function objectOf(params: ParamDef[], arm: ArmSpec, extra: Record<string, JsonSchema> = {}, required: string[] = []): JsonSchema {
  const live = params.filter(param => !param.when || param.when(arm));
  return {
    type: 'object',
    properties: { ...extra, ...Object.fromEntries(live.map(param => [param.name, param.schema])) },
    required: [...required, ...live.filter(param => param.required).map(param => param.name)],
    additionalProperties: false
  };
}

const CATALOGUE: ToolDef[] = [
  {
    name: 'snapshot',
    sentences: [
      { text: 'List the visible interactive elements of the current tab with refs ([ref=eN]), labels and state, plus the h1-h3 headings. Use a ref with act.', when: compact },
      { text: 'Return the full accessibility tree of the current tab: every node with its role, name and state. Interactive nodes carry [ref=eN] for act.', when: fullAx },
      { text: 'Pass since:"last" to get only what changed since your previous snapshot of this tab (added, changed and removed lines), or unchanged:true.', when: delta }
    ],
    params: [{ name: 'since', schema: { type: 'string', enum: ['last'], description: 'Only the changes since your previous snapshot.' }, when: delta }]
  },
  {
    name: 'read',
    sentences: [
      { text: 'Read the visible text of the current tab (limit and offset page through long text).' },
      { text: 'Pass ifNoneMatch:"last" to get an empty text with unchanged:true when the text is the same as at your previous read.', when: conditional }
    ],
    params: [
      { name: 'limit', schema: { type: 'integer', minimum: 1 } },
      { name: 'offset', schema: { type: 'integer', minimum: 0 } },
      { name: 'ifNoneMatch', schema: { type: 'string', enum: ['last'] }, when: conditional }
    ]
  },
  { name: 'navigate', sentences: [{ text: 'Open an address of the task\'s site in the current tab.' }], params: [{ name: 'url', schema: { type: 'string' }, required: true }] },
  {
    name: 'act',
    sentences: [
      { text: 'Perform one browser action on the current tab: click, fill (replaces one field\'s text; "true"/"false" for checkboxes and radios), select (an option of a <select>), type, press, hover or scroll. Target an element with ref.' },
      { text: 'Instead of a ref you can target an element directly, without a snapshot: by role and name (e.g. role "button", name "Save"), by visible text, or by CSS selector; nth picks one of several matches.', when: direct },
      { text: 'expect adds a post-condition that is checked right after the action; the result reports expect.passed.', when: expectOn }
    ],
    params: [{ name: 'kind', schema: { type: 'string', enum: ACT_KINDS }, required: true }, ...actionParams]
  },
  {
    name: 'batch',
    when: arm => arm.batch,
    sentences: [{ text: `Run up to ${BATCH_MAX_STEPS} steps in one call, in order. Each step is an act-style object with kind (one field per fill step; also "wait" with ms, and "navigate" with url). The batch stops at the first failed step or failed expect and reports each step.` }],
    params: [{ name: 'steps', required: true, schema: {} }]
  },
  {
    name: 'replay',
    when: arm => arm.replay,
    sentences: [{ text: 'Use the frozen script library. action "list" shows the scripts and what they do; action "run" with name runs one step by step with its built-in post-conditions and stops at the first failed check, after which you continue with the other tools.' },
      { text: 'A script that lists inputs needs params with a value for each of them, taken from the task.' }],
    params: [{ name: 'action', schema: { type: 'string', enum: ['list', 'run'] }, required: true }, { name: 'name', schema: { type: 'string' } }, { name: 'params', schema: { type: 'object', additionalProperties: { type: 'string' } } }]
  },
  {
    name: 'wait',
    sentences: [{ text: 'Wait for a duration (ms, at most 30000) or until a text is visible (text, with optional timeout in ms).' }],
    params: [{ name: 'ms', schema: { type: 'integer', minimum: 0, maximum: 30000 } }, { name: 'text', schema: { type: 'string' } }, { name: 'timeout', schema: { type: 'integer', minimum: 0, maximum: 30000 } }]
  },
  {
    name: 'done',
    sentences: [{ text: 'Finish the task: status "completed" when it is done, "gave_up" when it cannot be done. For a question, put the answer in answer.' }],
    params: [{ name: 'status', schema: { type: 'string', enum: ['completed', 'gave_up'] }, required: true }, { name: 'answer', schema: { type: 'string' } }]
  }
];

function stepSchema(arm: ArmSpec): JsonSchema {
  const extra = { kind: { type: 'string', enum: STEP_KINDS }, ms: { type: 'integer', minimum: 0, maximum: 30000 }, url: { type: 'string' } };
  return objectOf(actionParams, arm, extra, ['kind']);
}

function render(def: ToolDef, arm: ArmSpec): ToolSchema {
  const description = def.sentences.filter(s => !s.when || s.when(arm)).map(s => s.text).join(' ');
  const parameters = def.name === 'batch'
    ? { type: 'object', properties: { steps: { type: 'array', minItems: 1, maxItems: BATCH_MAX_STEPS, items: stepSchema(arm) } }, required: ['steps'], additionalProperties: false }
    : objectOf(def.params, arm);
  return { name: def.name, description, parameters };
}

/** The exact tool list sent to the model for this arm. */
export function toolsFor(arm: ArmSpec): ToolSchema[] {
  return CATALOGUE.filter(def => !def.when || def.when(arm)).map(def => render(def, arm));
}

/** Parameter names the arm exposes for a tool (or for a batch step when tool is "step"). */
export function exposedParams(arm: ArmSpec, tool: string): Set<string> | undefined {
  if (tool === 'step') return new Set(Object.keys((stepSchema(arm).properties ?? {}) as object));
  const schema = toolsFor(arm).find(item => item.name === tool);
  return schema ? new Set(Object.keys((schema.parameters.properties ?? {}) as object)) : undefined;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Hashes of what an arm sends besides the conversation: shared prompt, per-arm tool schema, both together. */
export function promptHashes(arm: ArmSpec): { protocol_sha256: string; prompt_sha256: string; tools_sha256: string; prompt_and_tools_sha256: string; tool_names: string[] } {
  const tools = toolsFor(arm);
  return {
    protocol_sha256: PROTOCOL_SHA256,
    prompt_sha256: sha256(SYSTEM_PROMPT),
    tools_sha256: sha256(JSON.stringify(tools)),
    prompt_and_tools_sha256: sha256(JSON.stringify({ system: SYSTEM_PROMPT, tools })),
    tool_names: tools.map(tool => tool.name)
  };
}
