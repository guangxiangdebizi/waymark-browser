import { createHash } from 'node:crypto';
import { basename, extname } from 'node:path';
import { z } from 'zod';
import { isFullPath, programArgSchema, PROGRAM_RUNNERS, programsOf, RECIPE_EFFECTS, recipeInputsSchema, type ProgramArg, type Recipe } from '../../core/plaza/recipe.js';
import type { PackageManifest } from '../../core/plaza/manifest.js';
import type { MountDraft } from '../programs/draft.js';
import { SCRIPT_ENDINGS } from '../programs/commandLine.js';
import { wordsOf } from '../programs/command.js';
import { asFile, decoded } from '../programs/text.js';
import type { PlazaPackage } from '../plaza/sources.js';

/** A mounted script as a recipe of one phase, and back into the draft its owner changes (docs/mounting.md). */

/** An hour is more than most scripts need, and one that hangs is noticed on the same day. The form changes it. */
export const PROGRAM_MINUTES = 60;

const fullPath = z.string().trim().min(1).max(1024).refine(isFullPath, 'the full path of a file');
const fileName = z.string().min(1).max(120).refine(name => name === basename(name.replaceAll('\\', '/')) && !/[<>:"|?*\u0000-\u001f]/.test(name) && SCRIPT_ENDINGS.includes(extname(name).slice(1).toLowerCase()), 'the name of a script, such as check.py');
/** A draft that comes over HTTP or from an agent. Its notes are for reading only. */
export const mountDraftSchema = z.object({
  id: z.string().max(80).optional(), name: z.string().trim().min(1).max(80), description: z.string().max(600).default(''),
  source: z.union([z.object({ path: fullPath }).strict(), z.object({ file: fileName, content: z.string().min(1) }).strict()]),
  with: z.enum(PROGRAM_RUNNERS), interpreter: fullPath.optional(),
  inputs: recipeInputsSchema.default({ type: 'object', properties: {}, required: [] }), args: z.array(programArgSchema).default([]), given: z.array(z.string().max(4000)).optional(),
  effect: z.enum(RECIPE_EFFECTS).exclude(['read']).default('draft'), limitMinutes: z.number().int().min(1).optional(), when: z.string().max(200).optional(), notes: z.unknown().optional()
}).strict();
export type GivenDraft = z.infer<typeof mountDraftSchema>;

/** The words a script always gets. */
export const fixedIn = (args: ProgramArg[]): string[] => args.filter(arg => typeof arg === 'string');

/** `check_stock.py` is mine.check-stock, and `card.py trends` mine.card-trends. A name without a letter an id may have gets one that is its own. */
export function idOf({ source, name, args }: Pick<GivenDraft, 'source' | 'name' | 'args'>, taken: (id: string) => boolean): string {
  const file = 'path' in source ? source.path.replaceAll('\\', '/') : source.file, stem = basename(file, extname(file)), fixed = fixedIn(args), other = fixed.findIndex(word => !/^[A-Za-z][\w-]*$/.test(word));
  const words = (said: string) => said.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50), commands = fixed.slice(0, other < 0 ? undefined : other);
  const base = `mine.${('path' in source ? words(stem) && words([stem, ...commands].join('-')) : words(name) || (/^script$/i.test(stem) ? '' : words(stem))) || createHash('sha256').update(`${file}\0${name}`).digest('hex').slice(0, 8)}`;
  let id = base;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}

/** `sha256`: of a file somebody else chose. It runs only as it was when the person allowed it. */
export function recipeFromDraft(draft: GivenDraft, { id, version, sha256 }: { id: string; version: string; sha256?: string }): { manifest: Record<string, unknown>; files: Record<string, string> } {
  const { source, effect } = draft, run = 'path' in source ? source.path : source.file, files: Record<string, string> = 'path' in source ? {} : { [source.file]: asFile(source.file, source.content) };
  const recipe = {
    inputs: draft.inputs, receipt: { fields: [], screenshots: 'none' },
    phases: [{ name: 'run', title: draft.name, effect, budgetMs: (draft.limitMinutes ?? PROGRAM_MINUTES) * 60_000,
      steps: [{ kind: 'program', run, with: draft.with, args: draft.args, ...(draft.interpreter ? { interpreter: draft.interpreter } : {}), ...(sha256 ? { sha256 } : {}) }] }]
  };
  return { files, manifest: { kind: 'automation', id, version, name: draft.name, description: draft.description.trim() || basename(run.replaceAll('\\', '/')), files: Object.keys(files), automation: { format: 'recipe', effects: effect, recipe } } };
}

/** The one program of a recipe that is a mounted script and nothing else. */
export function mountedIn(recipe: Pick<Recipe, 'phases'>) {
  const [step, ...more] = programsOf(recipe);
  return step && !more.length && recipe.phases.length === 1 ? step : undefined;
}

/**
 * Whether a draft is the automation that is there: the same words that stay as they are, and the same first answers named
 * on its line. Other words are another command of the script, or the same one for other work, and take no place but their
 * own (#443). Up to 0.42.0 nobody wrote down what a line had named: there the first answers themselves say it.
 */
export function sameLine({ manifest, source: { given } }: Pick<PlazaPackage, 'manifest' | 'source'>, draft: Pick<GivenDraft, 'args' | 'inputs' | 'given'>): boolean {
  const { inputs, phases } = manifest.automation!.recipe!, { args } = mountedIn({ phases })!, same = (one: string[], other: string[]) => JSON.stringify(one) === JSON.stringify(other), named = draft.given ?? [];
  const first = ({ properties }: GivenDraft['inputs']) => Object.fromEntries(Object.entries(properties).map(([name, field]) => [name, 'default' in field ? field.default : undefined]));
  return same(fixedIn(args), fixedIn(draft.args)) && (given ? same(given, named) : !named.length || same(wordsOf({ args }, first(inputs)), wordsOf(draft, first(draft.inputs))));
}

/** The draft it was made from, for whoever changes it. */
export function draftOf({ manifest, files, source: { given } }: Pick<PlazaPackage, 'manifest' | 'files' | 'source'>): MountDraft | undefined {
  const recipe = manifest.automation?.recipe, step = recipe && mountedIn(recipe);
  if (!recipe || !step) return undefined;
  const [phase] = recipe.phases;
  return {
    id: manifest.id, name: manifest.name ?? manifest.id, description: manifest.description, source: isFullPath(step.run) ? { path: step.run } : { file: step.run, content: decoded(files[step.run]) },
    with: step.with, ...(step.interpreter ? { interpreter: step.interpreter } : {}), inputs: recipe.inputs, args: step.args, ...(given ? { given } : {}), effect: phase.effect as MountDraft['effect'], limitMinutes: Math.ceil(phase.budgetMs / 60_000), notes: []
  };
}
