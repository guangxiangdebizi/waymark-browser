import type { BatchStep } from '../../browser/Batch.js';
import type { DeclarativeScript, ScriptInput } from '../../browser/scripts/script.js';
import type { InputField, RecipeStep } from '../../core/plaza/recipe.js';
import { WaymarkError } from '../../errors.js';

/**
 * "Save as recipe" from an induced script (#94, docs/scripts.md): the script's steps become one phase, the inputs the
 * person picked become the form, and the values of the others are written into the steps. What a recipe cannot repeat
 * (a ref of one page, a drag, a scroll) is listed under `dropped`, as induction lists what it left out.
 */

const ACTS = new Set(['click', 'fill', 'type', 'select', 'press', 'upload', 'hover']);
const SLOT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

function field(input: ScriptInput): InputField {
  const title = input.label ?? input.name;
  if (input.kind === 'number') return { type: 'number', title };
  if (input.kind === 'boolean') return { type: 'boolean', title };
  return { type: 'string', title, ...(input.kind === 'secret' ? { format: 'secret' as const } : {}) };
}

/** A script value, with each kept input as a recipe placeholder and each other one as its fixed value. */
function rewrite(text: string, kept: Set<string>, fixed: Record<string, string>, inJson = false): string {
  return text.replace(SLOT, (_all, name: string) => kept.has(name) ? `{{inputs.${name}}}` : inJson ? JSON.stringify(String(fixed[name])).slice(1, -1) : String(fixed[name]));
}

function target(step: BatchStep): Record<string, unknown> | undefined {
  const query = { ...(step.find ?? step.target ?? {}), ...(step.role ? { role: step.role } : {}), ...(step.name ? { name: step.name } : {}), ...(step.text ? { text: step.text } : {}), ...(step.selector ? { selector: step.selector } : {}) } as Record<string, unknown>;
  const way = Object.fromEntries(Object.entries(query).filter(([key, value]) => ['role', 'name', 'text', 'selector', 'exact'].includes(key) && value !== undefined));
  return way.role || way.name || way.text || way.selector ? way : undefined;
}

function convert(step: BatchStep, index: number, dropped: string[]): RecipeStep | undefined {
  if (step.kind === 'navigate' && step.url) return { kind: 'navigate', url: step.url };
  if (step.kind === 'wait' || step.kind === 'wait_jitter') return { kind: 'wait', ms: step.ms ?? 500 };
  if (step.kind === 'read' || step.kind === 'snapshot') return undefined;
  if (!ACTS.has(step.kind)) { dropped.push(`step ${index}: ${step.kind} cannot be repeated by a recipe`); return undefined; }
  const way = target(step);
  if (step.kind === 'press' && step.key) return { kind: 'press', key: step.key, ...(way ? { target: way } : {}) } as RecipeStep;
  if (!way) { dropped.push(`step ${index}: ${step.kind} has only a ref of one page, so it cannot be found again`); return undefined; }
  if (step.kind === 'upload') return { kind: 'upload', target: way, files: step.files ?? [] } as RecipeStep;
  if (step.kind === 'click' || step.kind === 'hover') return { kind: step.kind, target: way } as RecipeStep;
  return { kind: step.kind as 'fill' | 'type' | 'select', target: way, value: step.value ?? step.text ?? '' } as RecipeStep;
}

/** The most a step can take: what it waits for, or the time a step of its kind gets (steps.ts). */
const longest = (step: RecipeStep): number => step.kind === 'wait' ? step.ms : step.kind === 'upload' ? 600_000 : step.kind === 'navigate' ? 60_000 : 'timeoutMs' in step && step.timeoutMs || 15_000;

export interface FromScriptOptions { id?: string; name?: string; inputs?: string[]; values?: Record<string, string> }

/** The manifest of a recipe made from a saved script. */
export function recipeFromScript(script: DeclarativeScript, options: FromScriptOptions = {}): { manifest: Record<string, unknown>; dropped: string[] } {
  const inputs = script.inputs ?? [], kept = new Set(options.inputs ?? inputs.map(input => input.name)), fixed = options.values ?? {};
  const unknown = [...kept].filter(name => !inputs.some(input => input.name === name));
  const missing = inputs.filter(input => !kept.has(input.name) && fixed[input.name] === undefined).map(input => input.name);
  if (unknown.length || missing.length) throw new WaymarkError('USAGE', [unknown.length ? `The script has no input ${unknown.join(', ')}.` : '', missing.length ? `Give a fixed value for ${missing.join(', ')}, or keep ${missing.length > 1 ? 'them' : 'it'} as an input.` : ''].filter(Boolean).join(' ') + ' Nothing was saved.', { reason: 'RECIPE_FROM_SCRIPT', inputs: inputs.map(input => input.name) });
  const dropped: string[] = [];
  const steps = script.steps.flatMap((step, index) => convert(JSON.parse(rewrite(JSON.stringify(step), kept, fixed, true)) as BatchStep, index, dropped) ?? []);
  if (script.end?.text) steps.push({ kind: 'waitUntil', until: { exists: { text: rewrite(script.end.text, kept, fixed) } }, timeoutMs: script.end.timeoutMs ?? 15_000 });
  if (script.end?.url) steps.push({ kind: 'waitUntil', until: { url: { contains: rewrite(script.end.url, kept, fixed) } }, timeoutMs: script.end.timeoutMs ?? 15_000 });
  if (!steps.length) throw new WaymarkError('USAGE', `Nothing of script "${script.name}" can be repeated by a recipe: ${dropped.join('; ')}. Nothing was saved.`, { reason: 'RECIPE_FROM_SCRIPT_EMPTY', dropped });
  const writes = steps.some(step => ACTS.has(step.kind) && step.kind !== 'hover');
  const origins = [...new Set(steps.flatMap(step => step.kind === 'navigate' && URL.canParse(step.url) ? [new URL(step.url).origin] : []))];
  const id = options.id ?? `recipe.${script.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
  const properties = Object.fromEntries(inputs.filter(input => kept.has(input.name)).map(input => [input.name, field(input)]));
  return {
    dropped,
    manifest: {
      kind: 'automation', id, version: '1.0.0', name: options.name ?? script.name,
      description: script.description || `Made from the saved steps "${script.name}".`, author: 'saved from a script',
      automation: { format: 'recipe', effects: writes ? 'draft' : 'read', recipe: {
        ...(origins.length ? { origins } : {}),
        inputs: { type: 'object', properties, required: inputs.filter(input => kept.has(input.name) && input.required).map(input => input.name) },
        phases: [{ name: 'steps', title: script.name, effect: writes ? 'draft' : 'read', budgetMs: Math.max(120_000, steps.reduce((sum, step) => sum + longest(step), 0)), steps }]
      } }
    }
  };
}
