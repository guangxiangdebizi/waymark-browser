import type { Draft, Held } from './held.js';
import { atDraft } from './held.js';
import { ScheduleError, type Plan, type RecipeJob, type RecipePlan } from './plan.js';
import type { RunTrigger } from './trigger.js';
import type { RunVisits } from './visits.js';
import type { Why } from './why.js';

/** Only the id crosses into the scheduler. The full receipt stays in the recipe journal. */
export class RecipeFailure extends ScheduleError {
  constructor(message: string, readonly code: string, readonly recipeRun: string, readonly why?: Why) { super(message); }
}

export type RecipePlaces = 'pages' | 'visitors' | 'programs';
/** One field of a form as it stands, whoever filled it in: `name` in the language of the interface. A password has no `value`. */
export interface SetField { key: string; name: string; value?: string }
export interface RecipeDescription { name: string; about: string[]; tell?: boolean; /** What it runs with (#392). */ set?: SetField[]; /** What was changed since a person allowed the schedule more than a draft (#476). */ changed?: Held }

/**
 * How schedules reach recipes (#94) without depending on the plaza: the recipe service registers itself here when it is
 * made (src/ecosystem/recipes/service.ts). A plan with a recipe is checked by it before it is saved, and run by it when
 * its time comes, through the same scheduler, pacer and run history as every other plan.
 */
export interface RecipePlans {
  /** Refuses a plan whose recipe is not installed in that version, whose inputs are wrong, or that lacks a person's grant. */
  check(plan: RecipePlan, before?: Plan): Promise<void>;
  /** The plan with what Waymark itself notes of its grant: what the person had before them, and who has changed it since. */
  noted(plan: RecipePlan, before?: Plan): Promise<RecipePlan>;
  /** The plan as it may be written down: without the passwords in its inputs (core/secrets/inputSecrets.ts). `others`: the inputs of all other plans. */
  seal(plan: RecipePlan, others: () => Array<Record<string, unknown>>): Plan;
  /**
   * `folder`: where its programs may leave files, made when asked for. `trigger`: what set it off, where that was no
   * clock; its inputs may name that ({{before.summary}}, {{files}}), and its programs get it as a file.
   */
  run(plan: RecipeJob, visits: RunVisits, signal: AbortSignal, deadline: number, folder: () => string, trigger: RunTrigger): Promise<{ value: unknown; moduleHash: string; draft?: Draft }>;
  /** Whether this run of a recipe still stands at its draft. A person can let it go on in more than one place. `of`: and is what this plan says now. */
  waiting(run: string, of?: RecipePlan): boolean;
  /** Whose places a run takes: those of the pages of a person, or, as it opens nothing in their profile, of the visitors (#330) or the programs. */
  placesOf(plan: RecipePlan): RecipePlaces;
  /** Whether somebody runs it by hand right now, and a second run would be in the way of that one. */
  busy(plan: RecipePlan): boolean;
  /** So many signs the names of files may have together that one run is told. */
  room(plan: RecipePlan): number;
  /** What people call the recipe of a plan, and what this plan of it is about, in the language of the interface. */
  describe(plan: RecipePlan): RecipeDescription;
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
  try { return recipePlans().describe(plan as RecipePlan); } catch { return { name: plan.recipe.id, about: [] }; }
}

/** For the places a run takes. That of a recipe that is gone takes one of a page: it only says so. */
export function recipePlaces(plan: Plan): RecipePlaces {
  if (!plan.recipe) return 'pages';
  try { return recipePlans().placesOf(plan as RecipePlan); } catch { return 'pages'; }
}

/** How many signs of file names go to one run of a plan. Only a command line has an end. */
export function recipeRoom(plan: Plan): number {
  try { return plan.recipe ? recipePlans().room(plan as RecipePlan) : Infinity; } catch { return Infinity; }
}

/**
 * The run of the recipe that waits at its draft for a person, where the last run of the plan does (#476, #504): held for
 * the grant that the plan still has, or, without one, a run by hand that stands for what the plan says now.
 */
export function waitingRun(plan: Plan, last: { status?: string; code?: string; held?: Held; recipeRun?: string } | undefined): string | undefined {
  if (!plan.recipe || !last?.recipeRun || !atDraft(last) || last.held?.grantAt !== plan.recipe.grant?.at) return undefined;
  try { return recipePlans().waiting(last.recipeRun, plan.recipe.grant ? undefined : plan as RecipePlan) ? last.recipeRun : undefined; } catch { return undefined; }
}

/** Whether the recipe of a plan is at work for somebody who started it by hand. */
export function recipeBusy(plan: Plan): boolean {
  try { return plan.recipe !== undefined && recipePlans().busy(plan as RecipePlan); } catch { return false; }
}

/** A missed run of a recipe that needs a grant is never made up for: it runs at its time or not at all. */
export const ON_TIME_MS = 5 * 60_000;
export const madeUpFor = (plan: Plan): boolean => !plan.recipe || ['read', 'draft'].includes(plan.recipe.effects);
