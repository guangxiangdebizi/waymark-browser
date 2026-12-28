import { ScheduleError, type Plan, type RecipeJob } from './plan.js';
import type { RunVisits } from './visits.js';

/** Only the id crosses into the scheduler. The full receipt stays in the recipe journal. */
export class RecipeFailure extends ScheduleError {
  constructor(message: string, readonly code: string, readonly recipeRun: string) { super(message); }
}

export interface RecipeDescription { name: string; about: string[]; tell?: boolean }

/**
 * How schedules reach recipes (#94) without depending on the plaza: the recipe service registers itself here when it is
 * made (src/ecosystem/recipes/service.ts). A plan with a recipe is checked by it before it is saved, and run by it when
 * its time comes, through the same scheduler, pacer and run history as every other plan.
 */
export interface RecipePlans {
  /** Refuses a plan whose recipe is not installed in that version, whose inputs are wrong, or that lacks a person's grant. */
  check(plan: Plan & { recipe: NonNullable<Plan['recipe']> }, before?: Plan): Promise<void>;
  run(plan: RecipeJob, visits: RunVisits, signal: AbortSignal, deadline: number): Promise<{ value: unknown; moduleHash: string }>;
  /** Whether it reads with visitors of its own (#330) and opens nothing in the profile of a person. */
  hasVisitors(plan: Plan & { recipe: NonNullable<Plan['recipe']> }): boolean;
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

/** For the places a run takes. A recipe that is gone has no visitors: its run only says so. */
export function hasVisitors(plan: Plan): boolean {
  if (!plan.recipe) return false;
  try { return recipePlans().hasVisitors(plan as Parameters<RecipePlans['hasVisitors']>[0]); } catch { return false; }
}

/** A missed run of a recipe that needs a grant is never made up for: it runs at its time or not at all. */
export const ON_TIME_MS = 5 * 60_000;
export const madeUpFor = (plan: Plan): boolean => !plan.recipe || ['read', 'draft'].includes(plan.recipe.effects);
