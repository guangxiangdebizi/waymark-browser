import { createHash } from 'node:crypto';
import { z } from 'zod';
import { WaymarkError } from '../../errors.js';
import { listExpectSchema, targetWaySchema, type ListExpect } from './sitePack.js';

/**
 * A recipe (#94) is an automation a person can pick, fill in, run or schedule: typed inputs, named phases with their own
 * budget, read-back checks before the step that cannot be undone, the sites it may open and the highest effect it has.
 * It is the `recipe` format of an automation package (manifest.ts), so it is installed, granted, updated and rolled back
 * like every other package. This file is data only: the schema, how inputs are checked and filled in, and the key that
 * makes a second run of the same work continue the first instead of repeating it. src/ecosystem/recipes/ runs it.
 */

/** From harmless to irreversible. `read` and `draft` run when asked; the rest need a person's grant for that run or schedule. */
export const RECIPE_EFFECTS = ['read', 'draft', 'publish', 'delete', 'pay'] as const;
export type RecipeEffect = typeof RECIPE_EFFECTS[number];
export const effectRank = (effect: RecipeEffect): number => RECIPE_EFFECTS.indexOf(effect);
/** What runs without anybody's grant. */
export const UNGRANTED: RecipeEffect = 'draft';
export const needsGrant = (effect: RecipeEffect): boolean => effectRank(effect) > effectRank(UNGRANTED);

// The formats below check what a value is. How much a recipe may ask for is up to whoever wrote it; what is held against
// a recipe of somebody else is in foreignLimits.ts, with the reason of each number (#220).
const count = z.number().int().min(1);

// ---------------------------------------------------------------------------------------------------------- inputs
const scalar = {
  title: z.string().max(80).optional(),
  description: z.string().max(300).optional()
};
/** A file to upload: a path on this computer, still only from the upload allowlist when it is sent. */
const stringInput = z.object({ ...scalar, type: z.literal('string'), format: z.enum(['file', 'secret', 'url', 'multiline']).optional(), enum: z.array(z.string().max(200)).min(1).optional(),
  minLength: z.number().int().min(0).optional(), maxLength: count.optional(), pattern: z.string().max(200).optional(), default: z.string().max(2000).optional() }).strict();
const numberInput = z.object({ ...scalar, type: z.enum(['number', 'integer']), minimum: z.number().optional(), maximum: z.number().optional(), default: z.number().optional() }).strict();
const booleanInput = z.object({ ...scalar, type: z.literal('boolean'), default: z.boolean().optional() }).strict();
const itemField = z.union([stringInput, numberInput, booleanInput]);
const objectItem = z.object({ type: z.literal('object'), properties: z.record(z.string(), itemField), required: z.array(z.string()).optional() }).strict();
/** `maxItems` says how long the list may be. One that leaves it out goes as far as the list a person gives it. */
const arrayInput = z.object({ ...scalar, type: z.literal('array'), items: z.union([stringInput, numberInput, objectItem]), minItems: z.number().int().min(0).optional(), maxItems: count.optional(), default: z.array(z.union([z.string(), z.number()])).optional() }).strict();
export const inputFieldSchema = z.union([stringInput, numberInput, booleanInput, arrayInput]);
export type InputField = z.infer<typeof inputFieldSchema>;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
/** JSON Schema of the inputs, the subset a form can be drawn from: text, file, enum, number, boolean and bounded lists. */
export const recipeInputsSchema = z.object({
  type: z.literal('object').default('object'),
  properties: z.record(z.string().regex(NAME, 'an input name is letters, digits and _'), inputFieldSchema),
  required: z.array(z.string()).default([]),
  /** The order the form shows them in; the rest follow. */
  order: z.array(z.string()).optional()
}).strict().superRefine((value, ctx) => {
  for (const name of [...value.required, ...(value.order ?? [])]) if (!value.properties[name]) ctx.addIssue({ code: 'custom', message: `"${name}" is not an input` });
});
export type RecipeInputs = z.infer<typeof recipeInputsSchema>;

// ------------------------------------------------------------------------------------------------ targets, steps
/** A named target of the recipe's site pack, or the ways to find it written out. */
export const recipeTargetSchema = z.union([z.string().min(1).max(60), targetWaySchema, z.array(targetWaySchema).min(1)]);
export type RecipeTarget = z.infer<typeof recipeTargetSchema>;

const condText = z.string().max(2000);
export type RecipeCondition =
  | { exists: RecipeTarget } | { visible: RecipeTarget } | { enabled: RecipeTarget } | { disabled: RecipeTarget } | { checked: RecipeTarget }
  | { text: RecipeTarget; equals?: string; contains?: string } | { url: { contains?: string; equals?: string } }
  | { var: string; equals?: unknown; empty?: boolean } | { not: RecipeCondition } | { all: RecipeCondition[] } | { any: RecipeCondition[] };
export const conditionSchema: z.ZodType<RecipeCondition> = z.lazy(() => z.union([
  z.object({ exists: recipeTargetSchema }).strict(), z.object({ visible: recipeTargetSchema }).strict(),
  z.object({ enabled: recipeTargetSchema }).strict(), z.object({ disabled: recipeTargetSchema }).strict(), z.object({ checked: recipeTargetSchema }).strict(),
  z.object({ text: recipeTargetSchema, equals: condText.optional(), contains: condText.optional() }).strict(),
  z.object({ url: z.object({ contains: condText.optional(), equals: condText.optional() }).strict() }).strict(),
  /** A value of the run: a name of `vars`, or a path such as inputs.aiGenerated or chapter.at. */
  z.object({ var: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/), equals: z.unknown().optional(), empty: z.boolean().optional() }).strict(),
  z.object({ not: conditionSchema }).strict(), z.object({ all: z.array(conditionSchema).min(1) }).strict(), z.object({ any: z.array(conditionSchema).min(1) }).strict()
])) as z.ZodType<RecipeCondition>;

/** The time of one step. The budget of its phase ends it in any case. */
const timeout = z.number().int().min(100).optional();
export type { ListExpect };
const value = z.union([z.string(), z.number(), z.boolean()]);
/** How the readings of a collection are told: what the accounts did, what is on the lists, what a word finds, prices, texts. */
export const COLLECT_VIEWS = ['works', 'lists', 'found', 'offers', 'pages'] as const;
/**
 * Reads many pages of many sites, without sign-ins, in profiles of its own, and says what is new since the last time
 * (#330, src/ecosystem/collect/). What to read is what a person fills in: `links`, one on each line; `sites`; `words`.
 * `purposes` are those of the site packs that such a link, site or word may stand for.
 */
export interface CollectStep {
  kind: 'collect'; view: typeof COLLECT_VIEWS[number]; purposes: string[]; links?: string; sites?: string; words?: string;
  /** What counts as far above the usual, as a change of price, and the part of a page to look at. */
  times?: string | number; percent?: string | number; heading?: string;
  when?: string; below?: string | number;
  pages?: string | number;
  boards?: string;
  posts?: boolean | string; topics?: number | string;
  /** Whether what it finds is worth a message. */
  tell?: string | boolean;
}
/** What a program is started with. `command`: it starts by itself, as an .exe does. */
export const PROGRAM_RUNNERS = ['python', 'node', 'powershell', 'shell', 'command'] as const;
export type ProgramRunner = typeof PROGRAM_RUNNERS[number];
/** A fixed word, or an input: after its flag, once for each value of a list (`each`). An input left empty leaves out both, and a yes/no is its flag alone. */
export type ProgramArg = string | { input: string; flag?: string; each?: boolean };
/**
 * Runs a program of this computer (src/ecosystem/programs/): a file the package carries, or a file of the person's own by
 * its full path. Nobody can tell what a program does, so it is the only step of its phase, and never in one that only reads.
 */
export interface ProgramStep {
  kind: 'program'; run: string; with: ProgramRunner; args: ProgramArg[];
  /** The full path of the Python, Node or shell to use, where the usual one is not meant. */
  interpreter?: string;
  /** Where it starts; left out, the folder of the file. */
  cwd?: string;
  /** A person allowed the file as it was then, and it runs only so. Left out: as it is when it runs. */
  sha256?: string;
}
export const programArgSchema: z.ZodType<ProgramArg> = z.union([z.string().max(4000), z.object({ input: z.string().regex(NAME), flag: z.string().regex(/^[^\s=]+$/, 'a flag is one word, such as --day').max(80).optional(), each: z.boolean().optional() }).strict()]);
/** A file of this computer and not of the package. */
export const isFullPath = (path: string): boolean => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path);
export type RecipeStep =
  | { kind: 'navigate'; url: string }
  | { kind: 'click' | 'check' | 'hover'; target: RecipeTarget; timeoutMs?: number }
  | { kind: 'fill' | 'type'; target: RecipeTarget; value: string | number | boolean; content?: boolean; timeoutMs?: number }
  | { kind: 'select'; target: RecipeTarget; value: string | number | boolean; timeoutMs?: number }
  | { kind: 'press'; key: string; target?: RecipeTarget }
  | { kind: 'upload'; target: RecipeTarget; files: string | string[]; timeoutMs?: number }
  | { kind: 'waitUntil'; until: RecipeCondition; timeoutMs?: number }
  | { kind: 'wait'; ms: number }
  | { kind: 'if'; when: RecipeCondition; then: RecipeStep[]; else?: RecipeStep[] }
  | { kind: 'repeat'; times: number; until?: RecipeCondition; steps: RecipeStep[] }
  | { kind: 'forEach'; in: string; as: string; steps: RecipeStep[] }
  | { kind: 'read'; target: RecipeTarget; into: string; property?: 'text' | 'value' | 'checked' }
  | { kind: 'readList'; purpose: string; pack?: string; with?: Record<string, string>; into: string; max?: number; label?: string; expect?: ListExpect; onFail?: 'stop' | 'skip' }
  | CollectStep
  | ProgramStep
  | { kind: 'fail'; message: string };
export const stepSchema: z.ZodType<RecipeStep> = z.lazy(() => z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('navigate'), url: z.string().min(1).max(2000) }).strict(),
  z.object({ kind: z.enum(['click', 'check', 'hover']), target: recipeTargetSchema, timeoutMs: timeout }).strict(),
  /** `content`: this text is for readers (a post, a comment), so the content check judges it. Any other field is typed as given (#278). */
  z.object({ kind: z.enum(['fill', 'type']), target: recipeTargetSchema, value, content: z.boolean().optional(), timeoutMs: timeout }).strict(),
  z.object({ kind: z.literal('select'), target: recipeTargetSchema, value, timeoutMs: timeout }).strict(),
  z.object({ kind: z.literal('press'), key: z.string().min(1).max(40), target: recipeTargetSchema.optional() }).strict(),
  z.object({ kind: z.literal('upload'), target: recipeTargetSchema, files: z.union([z.string().min(1).max(2000), z.array(z.string().min(1).max(2000)).min(1)]), timeoutMs: timeout }).strict(),
  z.object({ kind: z.literal('waitUntil'), until: conditionSchema, timeoutMs: timeout }).strict(),
  z.object({ kind: z.literal('wait'), ms: z.number().int().min(0) }).strict(),
  z.object({ kind: z.literal('if'), when: conditionSchema, then: z.array(stepSchema), else: z.array(stepSchema).optional() }).strict(),
  /** `times` rounds, ended early by `until`. */
  z.object({ kind: z.literal('repeat'), times: count, until: conditionSchema.optional(), steps: z.array(stepSchema).min(1) }).strict(),
  /** Over a list input, one round for each entry. */
  z.object({ kind: z.literal('forEach'), in: z.string().regex(/^inputs\.[A-Za-z][A-Za-z0-9_]*$/, 'forEach goes over a list input: "inputs.<name>"'), as: z.string().regex(NAME), steps: z.array(stepSchema).min(1) }).strict(),
  z.object({ kind: z.literal('read'), target: recipeTargetSchema, into: z.string().regex(NAME), property: z.enum(['text', 'value', 'checked']).optional() }).strict(),
  /** Many rows of one purpose of a site pack, from the rendered page's state or its own response; never by running code. */
  z.object({ kind: z.literal('readList'), purpose: z.string().regex(/^[a-z][a-z0-9.-]{0,40}$/), pack: z.string().min(1).max(120).optional(), with: z.record(z.string(), z.string().max(400)).optional(), into: z.string().regex(NAME), max: count.optional(),
    /** Who the rows are of, for the receipt: "{{creator.creatorName}}". */
    label: z.string().max(200).optional(), expect: listExpectSchema.optional(),
    /** `skip`: a list that fails its expectations is recorded with its route, and the run goes on with the next item. */
    onFail: z.enum(['stop', 'skip']).default('stop') }).strict(),
  z.object({ kind: z.literal('collect'), view: z.enum(COLLECT_VIEWS), purposes: z.array(z.string().regex(/^[a-z][a-z0-9.-]{0,40}$/)).min(1), links: z.string().max(200).optional(), sites: z.string().max(200).optional(), words: z.string().max(200).optional(),
    when: z.string().max(200).optional(), below: z.union([z.string().max(200), z.number()]).optional(),
    pages: z.union([z.string().max(200), z.number().int().positive()]).optional(),
    boards: z.string().max(200).optional(),
    posts: z.union([z.boolean(), z.string().max(200)]).optional(), topics: z.union([z.number().int().positive(), z.string().max(200)]).optional(),
    times: z.union([z.string().max(200), z.number()]).optional(), percent: z.union([z.string().max(200), z.number()]).optional(), heading: z.string().max(400).optional(), tell: z.union([z.string().max(200), z.boolean()]).optional() }).strict(),
  z.object({ kind: z.literal('program'), run: z.string().min(1).max(1024), with: z.enum(PROGRAM_RUNNERS), args: z.array(programArgSchema).default([]),
    interpreter: z.string().min(1).max(1024).refine(isFullPath, 'the full path of a program').optional(), cwd: z.string().min(1).max(1024).refine(isFullPath, 'the full path of a folder').optional(), sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
  z.object({ kind: z.literal('fail'), message: z.string().min(1).max(400) }).strict()
])) as z.ZodType<RecipeStep>;

// ---------------------------------------------------------------------------------------------- phases and checks
/** How to find out, after a crash, whether an irreversible phase already took effect: open a page and look. */
const alreadyDoneSchema = z.object({ open: z.string().min(1).max(2000).optional(), when: conditionSchema, timeoutMs: timeout }).strict();
export const phaseSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/, 'a phase name is lower case letters, digits and dashes'),
  title: z.string().max(80).optional(),
  effect: z.enum(RECIPE_EFFECTS).default('read'),
  /** The phase's own time. A long upload gets minutes; it is not squeezed into one call. */
  budgetMs: z.number().int().min(1000).default(120_000),
  /** Its effect cannot be taken back: the intent is written down before it starts, and a rerun looks before repeating it. */
  irreversible: z.boolean().default(false),
  alreadyDone: alreadyDoneSchema.optional(),
  /** Opens the page the phase works on. Runs before the checks and the gate, so they read the right page; it only looks and opens. */
  prepare: z.array(stepSchema).optional(),
  steps: z.array(stepSchema).min(1)
}).strict();
export type RecipePhase = z.infer<typeof phaseSchema>;

export const checkSchema = z.object({
  /** The field's name in the receipt and in a failure. */
  field: z.string().min(1).max(60),
  target: recipeTargetSchema,
  property: z.enum(['text', 'value', 'checked']).default('value'),
  expect: z.union([z.string(), z.boolean(), z.number()]),
  match: z.enum(['equals', 'contains']).default('equals'),
  /** The phase it guards. Left out: the first phase that needs a grant. */
  before: z.string().optional()
}).strict();
export type RecipeCheck = z.infer<typeof checkSchema>;

const origin = z.string().regex(/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/, 'an origin such as https://www.example.com');
export const recipeSchema = z.object({
  inputs: recipeInputsSchema.default({ type: 'object', properties: {}, required: [] }),
  /** Every navigation is checked against these; left out, the origins of the site packs the recipe uses. */
  origins: z.array(origin).optional(),
  /** The sign-in the recipe needs, never credentials: which site, and which profile when the person has said so. */
  signIn: z.object({ site: z.string().min(1).max(120), note: z.string().max(200).optional() }).strict().optional(),
  phases: z.array(phaseSchema).min(1),
  checks: z.array(checkSchema).default([]),
  receipt: z.object({ fields: z.array(z.string().regex(NAME)).default([]), screenshots: z.enum(['checks', 'phases', 'none']).default('checks') }).strict().default({ fields: [], screenshots: 'checks' }),
  /** Waits between visits of one site, per profile's exit; the schedules' pacer keeps them. */
  pacing: z.object({ perSite: z.boolean().default(true) }).strict().optional()
}).strict();
export type Recipe = z.infer<typeof recipeSchema>;

/** The highest effect of any phase. */
export function highestEffect(recipe: Pick<Recipe, 'phases'>): RecipeEffect {
  return recipe.phases.reduce<RecipeEffect>((top, phase) => effectRank(phase.effect) > effectRank(top) ? phase.effect : top, 'read');
}

/** Every step, nested ones included, with the phase it is in. */
export function eachStep(recipe: Pick<Recipe, 'phases'>, visit: (step: RecipeStep, phase: RecipePhase) => void): void {
  const walk = (steps: RecipeStep[], phase: RecipePhase) => {
    for (const step of steps) {
      visit(step, phase);
      if (step.kind === 'if') { walk(step.then, phase); walk(step.else ?? [], phase); }
      if (step.kind === 'repeat' || step.kind === 'forEach') walk(step.steps, phase);
    }
  };
  for (const phase of recipe.phases) walk([...phase.prepare ?? [], ...phase.steps], phase);
}

/** The step of a recipe that reads in profiles of its own; such a recipe opens no page in that of the person. */
export function collectStepOf(recipe: Pick<Recipe, 'phases'>): CollectStep | undefined {
  let found: CollectStep | undefined;
  eachStep(recipe, step => { if (step.kind === 'collect') found = step; });
  return found;
}

/** The programs a recipe runs, in the order of its phases. */
export function programsOf(recipe: Pick<Recipe, 'phases'>): ProgramStep[] {
  const found: ProgramStep[] = [];
  eachStep(recipe, step => { if (step.kind === 'program') found.push(step); });
  return found;
}
/** Whether it does nothing on a page: such a recipe opens none, and holds no profile. */
export const onlyPrograms = (recipe: Pick<Recipe, 'phases'>): boolean => recipe.phases.every(({ prepare, steps }) => !prepare?.length && steps.every(({ kind }) => kind === 'program'));

/** Steps that can change something on a site; a `read` phase has none of them. */
const ACTS = new Set<RecipeStep['kind']>(['click', 'check', 'fill', 'type', 'select', 'press', 'upload']);

/** Problems a recipe has beyond its shape: phases named twice, checks for no phase, references to inputs it does not have. */
export function lintRecipe(recipe: Recipe): string[] {
  const problems: string[] = [], names = new Set<string>(), inputs = recipe.inputs.properties;
  for (const phase of recipe.phases) {
    if (names.has(phase.name)) problems.push(`phase "${phase.name}" is named twice`);
    names.add(phase.name);
    if (phase.irreversible && phase.effect === 'read') problems.push(`phase "${phase.name}" is irreversible but only reads`);
    for (const step of phase.prepare ?? []) if (ACTS.has(step.kind) && step.kind !== 'click') problems.push(`phase "${phase.name}": prepare only opens pages, so it has no ${step.kind} step`);
  }
  for (const check of recipe.checks) if (check.before && !names.has(check.before)) problems.push(`check "${check.field}" is before "${check.before}", which is no phase`);
  const text = JSON.stringify(recipe.phases) + JSON.stringify(recipe.checks);
  for (const [, name] of text.matchAll(/\{\{\s*inputs\.([A-Za-z][A-Za-z0-9_]*)/g)) if (!inputs[name]) problems.push(`"{{inputs.${name}}}" names no input`);
  if (collectStepOf(recipe) && (recipe.phases.length > 1 || recipe.phases[0].steps.length > 1 || recipe.phases[0].prepare?.length || recipe.phases[0].effect !== 'read' || recipe.checks.length)) problems.push('a collect step is all its recipe does: one phase that reads, with that step alone');
  eachStep(recipe, (step, phase) => {
    if (phase.effect === 'read' && ACTS.has(step.kind)) problems.push(`phase "${phase.name}" only reads, but has a ${step.kind} step: a click or an entry can change something, so it belongs in a phase whose effect is at least draft`);
    if (step.kind === 'forEach' && inputs[step.in.slice(7)]?.type !== 'array') problems.push(`phase "${phase.name}": forEach goes over ${step.in}, which is no list input`);
    if (step.kind === 'upload' && phase.effect === 'read') problems.push(`phase "${phase.name}" uploads, so its effect is at least draft`);
    if (step.kind !== 'program') return;
    if (phase.steps.length > 1 || phase.prepare?.length || phase.steps[0] !== step) problems.push(`phase "${phase.name}": a program is all its phase does`);
    if (phase.effect === 'read') problems.push(`phase "${phase.name}" runs a program, and nobody can tell what that does, so its effect is at least draft`);
    for (const arg of step.args) if (typeof arg === 'object') {
      const field = inputs[arg.input];
      if (!field) problems.push(`phase "${phase.name}": "${arg.input}" is not an input`);
      else if (field.type === 'boolean' && !arg.flag) problems.push(`phase "${phase.name}": ${arg.input} is a yes/no, so it needs the flag that says yes`);
      else if (field.type === 'array' && field.items.type === 'object') problems.push(`phase "${phase.name}": ${arg.input} is a table; a program reads it from WAYMARK_INPUTS`);
    }
  });
  if (onlyPrograms(recipe) && recipe.checks.length) problems.push('checks read a page, and this recipe opens none');
  return problems;
}

/** Permissions a recipe needs whatever its manifest declares: write above read, upload, and the sites it opens. */
export function recipePermissions(recipe: Recipe): string[] {
  const needed = new Set<string>(['read']);
  if (highestEffect(recipe) !== 'read') needed.add('write');
  eachStep(recipe, step => { if (step.kind === 'upload') needed.add('upload'); });
  for (const item of recipe.origins ?? []) needed.add(`origin:${item}`);
  return [...needed];
}

// --------------------------------------------------------------------------------------------- inputs at run time
export type InputValues = Record<string, unknown>;

/** Names of inputs that are secrets: never written to a journal or a receipt. */
export const secretInputs = (inputs: RecipeInputs): string[] => Object.entries(inputs.properties).filter(([, field]) => field.type === 'string' && field.format === 'secret').map(([name]) => name);

function checkScalar(field: z.infer<typeof itemField>, value: unknown, where: string, problems: string[]): unknown {
  if (field.type === 'boolean') return typeof value === 'boolean' ? value : value === 'true' ? true : value === 'false' ? false : (problems.push(`${where} is yes or no`), value);
  if (field.type === 'number' || field.type === 'integer') {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isFinite(number) || (field.type === 'integer' && !Number.isInteger(number))) { problems.push(`${where} is a ${field.type === 'integer' ? 'whole number' : 'number'}`); return value; }
    if (field.minimum !== undefined && number < field.minimum) problems.push(`${where} is at least ${field.minimum}`);
    if (field.maximum !== undefined && number > field.maximum) problems.push(`${where} is at most ${field.maximum}`);
    return number;
  }
  if (typeof value !== 'string') { problems.push(`${where} is text`); return value; }
  return checkText(field as z.infer<typeof stringInput>, value, where, problems);
}

function checkText(field: z.infer<typeof stringInput>, value: string, where: string, problems: string[]): string {
  if (field.enum && !field.enum.includes(value)) problems.push(`${where} is one of ${field.enum.join(', ')}`);
  if (field.minLength !== undefined && value.length < field.minLength) problems.push(`${where} has at least ${field.minLength} characters`);
  if (field.maxLength !== undefined && value.length > field.maxLength) problems.push(`${where} has at most ${field.maxLength} characters (it has ${value.length})`);
  if (field.pattern && !new RegExp(field.pattern, 'u').test(value)) problems.push(`${where} does not have the expected form`);
  if (field.format === 'url' && !/^https?:\/\//.test(value)) problems.push(`${where} is an http(s) address`);
  return value;
}

function checkItem(field: z.infer<typeof arrayInput>['items'], value: unknown, where: string, problems: string[]): unknown {
  if (field.type !== 'object') return checkScalar(field, value, where, problems);
  if (!value || typeof value !== 'object' || Array.isArray(value)) { problems.push(`${where} is an object`); return value; }
  const row = value as Record<string, unknown>, out: Record<string, unknown> = {};
  for (const key of Object.keys(row)) if (!field.properties[key]) problems.push(`${where} has no field "${key}"`);
  for (const [key, inner] of Object.entries(field.properties)) {
    if (row[key] === undefined || row[key] === '') { if (field.required?.includes(key)) problems.push(`${where}.${key} is required`); continue; }
    out[key] = checkScalar(inner, row[key], `${where}.${key}`, problems);
  }
  return out;
}

/**
 * A list as somebody types it (#381): one entry on each line, or entries with commas between them. An address may hold a
 * comma itself, so in a list of addresses a comma parts two only where a space or the next address follows.
 */
export function listOf(text: string, addresses = false): string[] {
  const parts = addresses ? /\r?\n|[,，](?=\s|https?:\/\/)/ : /\r?\n|[,，]/;
  return text.split(parts).map(entry => entry.trim()).filter(Boolean);
}

/** What a list looks like, with entries that are allowed where there is a choice: `["a","b"] or a, b`. */
function listExample(items: z.infer<typeof arrayInput>['items']): string {
  if (items.type === 'object') return `for example [{${Object.keys(items.properties).slice(0, 2).map(key => `"${key}": …`).join(', ')}}]`;
  const some = items.type === 'string' ? items.enum?.slice(0, 2) ?? (items.format === 'url' ? ['https://a.example/1', 'https://b.example/2'] : ['one', 'two']) : [1, 2];
  return `for example ${JSON.stringify(some)} or ${some.join(', ')}`;
}

/** Text for a list is taken apart here, so that the command line, a tool call and the page all take the same words. */
function asList(items: z.infer<typeof arrayInput>['items'], value: unknown): unknown {
  if (typeof value !== 'string' || items.type === 'object') return value;
  const text = value.trim();
  if (text.startsWith('[')) try { const given: unknown = JSON.parse(text); if (Array.isArray(given)) return given; } catch { /* it is text after all */ }
  // Commas with nothing between them are an input that was left empty.
  const entries = listOf(text, items.type === 'string' && (items.format === 'url' || /https?:\/\//.test(text)));
  return entries.length ? entries : undefined;
}

/** Checks values against the inputs, fills in defaults, and names every problem at once. Nothing runs on a refusal. */
export function validateInputs(inputs: RecipeInputs, given: InputValues): InputValues {
  const problems: string[] = [], out: InputValues = {};
  for (const key of Object.keys(given)) if (!inputs.properties[key]) problems.push(`"${key}" is not an input of this recipe`);
  for (const [name, field] of Object.entries(inputs.properties)) {
    const said = given[name] === '' && field.type !== 'string' ? undefined : given[name] ?? ('default' in field ? field.default : undefined);
    const value = field.type === 'array' ? asList(field.items, said) : said;
    if (value === undefined || (value === '' && inputs.required.includes(name))) {
      if (inputs.required.includes(name)) problems.push(`${field.title ?? name} is required`);
      // Left empty: text is empty, a list has nothing in it, yes/no is no. A number has no value unless it has a default.
      else if (field.type !== 'number' && field.type !== 'integer') out[name] = field.type === 'array' ? [] : field.type === 'boolean' ? false : '';
      continue;
    }
    if (value === '') { out[name] = ''; continue; }
    if (field.type !== 'array') { out[name] = checkScalar(field, value, field.title ?? name, problems); continue; }
    if (!Array.isArray(value)) { problems.push(`${field.title ?? name} is a list, ${listExample(field.items)}`); continue; }
    if (field.maxItems !== undefined && value.length > field.maxItems) problems.push(`${field.title ?? name} has at most ${field.maxItems} entries (it has ${value.length})`);
    if (field.minItems !== undefined && value.length < field.minItems) problems.push(`${field.title ?? name} has at least ${field.minItems} entries`);
    out[name] = value.map((item, i) => checkItem(field.items, item, `${field.title ?? name}[${i + 1}]`, problems));
  }
  if (problems.length) throw new WaymarkError('USAGE', `The inputs are not right: ${problems.join('; ')}. Nothing ran.`, { reason: 'RECIPE_INPUTS', problems });
  return out;
}

/**
 * One entry of a list, with what was left empty in it filled in as for a field of the form: its default, or empty text, or
 * no. It is done where the entry is used, and not to the inputs, because these are what tells whether work was done before.
 */
export function filledItem(field: InputField | undefined, item: unknown): unknown {
  if (field?.type !== 'array' || field.items.type !== 'object' || !item || typeof item !== 'object') return item;
  const empty = Object.entries(field.items.properties).flatMap(([key, inner]): Array<[string, unknown]> =>
    inner.default !== undefined ? [[key, inner.default]] : inner.type === 'string' ? [[key, '']] : inner.type === 'boolean' ? [[key, false]] : []);
  return { ...Object.fromEntries(empty), ...item };
}

/** Values safe to keep: secrets replaced by a mark. */
export function keepableInputs(inputs: RecipeInputs, values: InputValues): InputValues {
  const secret = new Set(secretInputs(inputs));
  return Object.fromEntries(Object.entries(values).map(([key, item]) => [key, secret.has(key) ? '[secret]' : item]));
}

/** The same text for the same content, whatever order its fields were written in. */
export const canonical = (item: unknown): string => JSON.stringify(item, (_key, inner) => inner && typeof inner === 'object' && !Array.isArray(inner)
  ? Object.fromEntries(Object.keys(inner).sort().map(key => [key, (inner as Record<string, unknown>)[key]])) : inner);

/**
 * The same recipe version, profile and inputs are the same work. A second run with this key continues the first, and one
 * that took an irreversible effect is not repeated. Secret values enter the key only as their hash.
 */
export function idempotencyKey(recipe: { id: string; version: string }, profile: string, inputs: InputValues, secrets: readonly string[] = []): string {
  const hidden = Object.fromEntries(Object.entries(inputs).map(([key, item]) => [key, secrets.includes(key) ? createHash('sha256').update(String(item)).digest('hex') : item]));
  return createHash('sha256').update('waymark-recipe\0').update(canonical([recipe.id, recipe.version, profile, hidden])).digest('hex').slice(0, 32);
}

// ------------------------------------------------------------------------------------------------------ templates
export interface TemplateScope { inputs: InputValues; vars: Record<string, unknown>; item?: Record<string, unknown>; [name: string]: unknown }
const TEMPLATE = /\{\{([^{}]+)\}\}/g;

export function lookup(scope: TemplateScope, path: string): unknown {
  return path.split('.').reduce<unknown>((item, key) => item && typeof item === 'object' ? (item as Record<string, unknown>)[key] : undefined, scope);
}

/** Filters a placeholder may name after its path, as in `{{inputs.video|basename}}` or `{{inputs.chapters|map:title|join:" / "}}`. */
const FILTERS: Record<string, (value: unknown, arg: string) => unknown> = {
  basename: value => String(value).split(/[\\/]/).pop() ?? '',
  lower: value => String(value).toLowerCase(),
  trim: value => String(value).trim(),
  map: (value, arg) => Array.isArray(value) ? value.map(item => item && typeof item === 'object' ? (item as Record<string, unknown>)[arg] : undefined) : value,
  join: (value, arg) => Array.isArray(value) ? value.join(arg || ', ') : value
};

function evaluate(expression: string, scope: TemplateScope): unknown {
  const [path, ...filters] = expression.split('|');
  const missing = () => new WaymarkError('USAGE', `The recipe uses "{{${expression.trim()}}}", which has no value in this run. Nothing more was done.`, { reason: 'TEMPLATE_VALUE_MISSING', path: path.trim() });
  if (!/^\s*[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*\s*$/.test(path)) throw missing();
  let value = lookup(scope, path.trim());
  if (value === undefined) throw missing();
  for (const filter of filters) {
    const [, name, raw = ''] = /^\s*([a-z]+)(?::(.*))?$/s.exec(filter) ?? [];
    const arg = /^\s*"(.*)"\s*$/s.exec(raw)?.[1] ?? raw.trim();
    if (!name || !FILTERS[name]) throw new WaymarkError('USAGE', `"${filter.trim()}" in "{{${expression.trim()}}}" is no filter. Filters: ${Object.keys(FILTERS).join(', ')}.`, { reason: 'TEMPLATE_FILTER' });
    value = FILTERS[name](value, arg);
  }
  return value;
}

/** Fills `{{inputs.x}}`, `{{vars.x}}` and `{{<forEach name>.x}}`. A value that is one placeholder keeps its type (a list of files stays a list). */
export function fillTemplate(text: string, scope: TemplateScope): unknown {
  const whole = /^\{\{([^{}]+)\}\}$/.exec(text);
  if (whole) return evaluate(whole[1], scope);
  return text.replace(TEMPLATE, (_all, expression: string) => {
    const found = evaluate(expression, scope);
    return typeof found === 'object' && found !== null ? JSON.stringify(found) : String(found);
  });
}

/** Fills every string in a value. */
export function fillDeep<T>(value: T, scope: TemplateScope): T {
  if (typeof value === 'string') return fillTemplate(value, scope) as T;
  if (Array.isArray(value)) return value.flatMap(item => { const filled = fillDeep(item, scope); return Array.isArray(filled) && typeof item === 'string' ? filled : [filled]; }) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fillDeep(inner, scope)])) as T;
  return value;
}
