import { ScheduleError, type Plan, type RecipeJob } from './plan.js';
import type { RunTrigger } from './trigger.js';
import type { RunVisits } from './visits.js';

/** Only the id crosses into the scheduler. The full receipt stays in the recipe journal. */
export class RecipeFailure extends ScheduleError {
  constructor(message: string, readonly code: string, readonly recipeRun: string) { super(message); }
}

export type RecipePlaces = 'pages' | 'visitors' | 'programs';
export interface RecipeDescription { name: string; about: string[]; tell?: boolean }

/**
 * How schedules reach recipes (#94) without depending on the plaza: the recipe service registers itself here when it is
 * made (src/ecosystem/recipes/service.ts). A plan with a recipe is checked by it before it is saved, and run by it when
 * its time comes, through the same scheduler, pacer and run history as every other plan.
 */
export interface RecipePlans {
  /** Refuses a plan whose recipe is not installed in that version, whose inputs are wrong, or that lacks a person's grant. */
  check(plan: Plan & { recipe: NonNullable<Plan['recipe']> }, before?: Plan): Promise<void>;
  /** The plan as it may be written down: without the passwords in its inputs (core/secrets/inputSecrets.ts). `others`: the inputs of all other plans. */
  seal(plan: Plan & { recipe: NonNullable<Plan['recipe']> }, others: () => Array<Record<string, unknown>>): Plan;
  /**
   * `folder`: where its programs may leave files, made when asked for. `trigger`: what set it off, where that was no
   * clock; its inputs may name that ({{before.summary}}, {{files}}), and its programs get it as a file.
   */
  run(plan: RecipeJob, visits: RunVisits, signal: AbortSignal, deadline: number, folder: () => string, trigger: RunTrigger): Promise<{ value: unknown; moduleHash: string }>;
  /** Whose places a run takes: those of the pages of a person, or, as it opens nothing in their profile, of the visitors (#330) or the programs. */
  placesOf(plan: Plan & { recipe: NonNullable<Plan['recipe']> }): RecipePlaces;
  /** Whether somebody runs it by hand right now, and a second run would be in the way of that one. */
  busy(plan: Plan & { recipe: NonNullable<Plan['recipe']> }): boolean;
  /** So many signs the names of files may have together that one run is told. */
  room(plan: Plan & { recipe: NonNullable<Plan['recipe']> }): number;
  /** What people call the recipe of a plan, and what this plan of it is about, in the language of the interface. */
  describe(plan: Plan & { recipe: NonNullable<Plan['recipe']> }): RecipeDescription;
}

let port: RecipePlans | undefined;
export function useRecipePlans(next: RecipePlans | undefined): void { port = next; }
export function recipePlans(): RecipePlans {
  if (!port) throw new ScheduleError('Recipes are not available in this Waymark.');
  return port;
}

/** For lists. Of a recipe that is gone the id is left. */
export function recipeSaid(plan: Plan): RecipeDescription | undefined {
  if (!plan.recipe) return undefined;
  try { return recipePlans().describe(plan as Parameters<RecipePlans['describe']>[0]); } catch { return { name: plan.recipe.id, about: [] }; }
}

/** For the places a run takes. That of a recipe that is gone takes one of a page: it only says so. */
export function recipePlaces(plan: Plan): RecipePlaces {
  if (!plan.recipe) return 'pages';
  try { return recipePlans().placesOf(plan as Parameters<RecipePlans['placesOf']>[0]); } catch { return 'pages'; }
}

/** How many signs of file names go to one run of a plan. Only a command line has an end. */
export function recipeRoom(plan: Plan): number {
  try { return plan.recipe ? recipePlans().room(plan as Parameters<RecipePlans['room']>[0]) : Infinity; } catch { return Infinity; }
}

/** Whether the recipe of a plan is at work for somebody who started it by hand. */
export function recipeBusy(plan: Plan): boolean {
  try { return plan.recipe !== undefined && recipePlans().busy(plan as Parameters<RecipePlans['busy']>[0]); } catch { return false; }
}

/** A missed run of a recipe that needs a grant is never made up for: it runs at its time or not at all. */
export const ON_TIME_MS = 5 * 60_000;
export const madeUpFor = (plan: Plan): boolean => !plan.recipe || ['read', 'draft'].includes(plan.recipe.effects);
