import type { PackageManifest } from '../../core/plaza/manifest.js';
import { collectStepOf, highestEffect, type ProgramRunner, type Recipe, type RecipeEffect } from '../../core/plaza/recipe.js';
import type { Block } from '../../schedules/results.js';
import type { RunFile } from '../../schedules/runFiles.js';
import { mountedIn } from './fromProgram.js';
import type { PlazaPackage } from '../plaza/sources.js';
import type { RunRecord } from './journal.js';

/** What a person looks at after a run (#94): what happened, phase by phase, what was read back, and what is next. */
export interface Receipt {
  run: string;
  recipe: { id: string; version: string; name?: string };
  profile: string;
  status: RunRecord['status'];
  grant: RecipeEffect;
  grantedBy?: string;
  trigger: RunRecord['trigger'];
  by: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  phase?: string;
  phases: Array<{ name: string; title?: string; effect: RecipeEffect; irreversible: boolean; status: string; ms?: number; note?: string }>;
  checks: RunRecord['checks'];
  fields: Record<string, unknown>;
  screenshots: string[];
  rows?: RunRecord['rows'];
  sites?: RunRecord['sites'];
  /** The schedule it was made for. */
  schedule?: string;
  /** Of a schedule: who set it off, who had changed its inputs or account last if that was no person, and why it stopped at the draft all the same. */
  startedBy?: RunRecord['startedBy'];
  filledBy?: RunRecord['filled'];
  held?: RunRecord['held'];
  /** Of a collecting run: what it was about, what it found, and with one receipt the tables of it. */
  about?: string[];
  report?: RunRecord['report'] & { blocks?: Block[] };
  counted?: RunRecord['counted'];
  /** Of a run with programs: which files ran, and what they left. */
  programs?: RunRecord['programs'];
  /** What it was made with, to compare it with another run. */
  context?: RunRecord['context'];
  files?: RunFile[];
  inputs: RunRecord['inputs'];
  error?: RunRecord['error'];
  /** The tab that is open at a page that asks for a person. */
  stands?: { origin: string; page: number };
  next?: string;
  alreadyDone?: boolean;
  events: RunRecord['events'];
}

/** What can be done next, in words. A page that is open and asks for a person comes before the next try; what the run itself asks of them comes before both. */
const nextOf = ({ stands, status, next }: RunRecord): string | undefined => stands?.page === undefined || status === 'gated' || status === 'needs_look' ? next
  : `${stands.origin} did not let the run past, and its page is still open (page ${stands.page}). A person can do there what the site asks for, such as a captcha; then ${status === 'succeeded' ? 'run it again' : 'continue the run'}.`;

export function receiptOf(record: RunRecord & { alreadyDone?: boolean }, recipe: Recipe | undefined): Receipt {
  const phases = (recipe?.phases ?? []).map(phase => ({ name: phase.name, title: phase.title, effect: phase.effect, irreversible: phase.irreversible,
    status: record.phases[phase.name]?.status ?? 'waiting', ms: record.phases[phase.name]?.ms, note: record.phases[phase.name]?.note }));
  const fields = Object.fromEntries((recipe?.receipt.fields ?? []).map(name => [name, record.vars[name] ?? null])), next = nextOf(record);
  return {
    run: record.id, recipe: { id: record.recipe.id, version: record.recipe.version, ...(record.recipe.name ? { name: record.recipe.name } : {}) }, profile: record.profile, status: record.status, grant: record.grant,
    ...(record.grantedBy ? { grantedBy: record.grantedBy } : {}), trigger: record.trigger, by: record.by, ...(record.schedule ? { schedule: record.schedule } : {}), ...(record.startedBy ? { startedBy: record.startedBy } : {}), ...(record.filled ? { filledBy: record.filled } : {}), ...(record.held ? { held: record.held } : {}), startedAt: record.startedAt,
    ...(record.endedAt ? { endedAt: record.endedAt, durationMs: Date.parse(record.endedAt) - Date.parse(record.startedAt) } : {}),
    ...(record.phase ? { phase: record.phase } : {}), phases, checks: record.checks, fields, screenshots: record.screenshots,
    ...(record.rows ? { rows: record.rows } : {}), ...(record.sites ? { sites: record.sites } : {}), ...(record.report ? { report: record.report } : {}), ...(record.counted ? { counted: record.counted } : {}), ...(record.programs ? { programs: record.programs } : {}), ...(record.context ? { context: record.context } : {}), inputs: record.inputs,
    ...(record.error ? { error: record.error } : {}), ...(record.stands?.page !== undefined ? { stands: { origin: record.stands.origin, page: record.stands.page } } : {}), ...(next ? { next } : {}), ...(record.alreadyDone ? { alreadyDone: true } : {}),
    events: record.events.slice(-20)
  };
}

/**
 * One recipe as the automations page, the CLI and an agent see it: what it does, where, how far it goes, and its form, all
 * as the installed version has it, because that is the one that runs. `version`, `hash` and `permissions` are those of the
 * package on offer, which may be an update.
 */
export interface RecipeSummary {
  id: string; name: string; description: string; version: string; author?: string;
  effects: RecipeEffect; sites: string[]; signIn?: string;
  phases: Array<{ name: string; title?: string; effect: RecipeEffect; irreversible: boolean; budgetMs: number }>;
  inputs: Recipe['inputs'];
  permissions: string[]; hash: string; source: PlazaPackage['source']['kind'];
  installed?: { version: string; hash: string; previous?: string };
  update: boolean;
  /** Ships with Waymark and only reads: it runs as it is. */
  ready?: true;
  /** Reads many pages in profiles of its own and says what is new (#330). */
  strategy?: string;
  /** A script and nothing else (docs/mounting.md). `own`: of the person themselves, who may change it here. */
  mounted?: { file: string; with: ProgramRunner; own: boolean };
}

export const isRecipeManifest = (manifest: PackageManifest): boolean => manifest.kind === 'automation' && manifest.automation?.format === 'recipe';

/** The hosts a recipe opens: its origins, or those of its pack and of the packs it reads. */
export function sitesOf(recipe: Recipe, packOrigins: string[]): string[] {
  return [...new Set([...(recipe.origins ?? []), ...packOrigins].map(origin => new URL(origin).hostname.replace(/^www\./, '')))];
}

export function summaryOf(item: { manifest: PackageManifest; hash: string; source: PlazaPackage['source']; permissions: string[]; installed?: { version: string; hash: string; previous?: string }; update: boolean; ready?: true }, packOrigins: string[], runs = item.manifest): RecipeSummary {
  const recipe = runs.automation!.recipe!, collects = collectStepOf(recipe), script = mountedIn(recipe);
  return {
    id: runs.id, name: runs.name ?? runs.id, description: runs.description, version: item.manifest.version,
    ...(runs.author ? { author: runs.author } : {}), effects: highestEffect(recipe), sites: sitesOf(recipe, packOrigins),
    ...(recipe.signIn ? { signIn: recipe.signIn.site } : {}),
    phases: recipe.phases.map(phase => ({ name: phase.name, title: phase.title, effect: phase.effect, irreversible: phase.irreversible, budgetMs: phase.budgetMs })),
    inputs: recipe.inputs, permissions: item.permissions, hash: item.hash, source: item.source.kind,
    ...(item.installed ? { installed: item.installed } : {}), update: item.update, ...(item.ready ? { ready: true as const } : {}), ...(collects ? { strategy: collects.view } : {}), ...(script ? { mounted: { file: script.run, with: script.with, own: item.source.own === true } } : {})
  };
}
