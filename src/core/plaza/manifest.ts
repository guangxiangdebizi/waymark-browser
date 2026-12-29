import { createHash } from 'node:crypto';
import { z } from 'zod';
import { beyondForeignLimits } from './foreignLimits.js';
import { uiSlotCardSchema } from './uiSlots.js';
import { sitePackSchema } from './sitePack.js';
import { highestEffect, isFullPath, lintRecipe, programsOf, RECIPE_EFFECTS, recipePermissions, recipeSchema } from './recipe.js';

/**
 * One package format for the plaza (#125): automations (what job to do), capability providers (how the browser does a
 * step) and site packs (what Waymark knows about one site). The same install, grant, trust, update and rollback path
 * serves all three (src/ecosystem/plaza/registry.ts). This file is data only: schemas, the content hash and the diff a
 * person reads before an update.
 */

export const PACKAGE_KINDS = ['automation', 'capability', 'site-pack'] as const;
export type PackageKind = typeof PACKAGE_KINDS[number];

/** Slots a package may fill. Kept here, beside the format, so core does not depend on capabilities. */
export const PACKAGE_SLOTS = [
  'pointer', 'keyboard', 'pacing', 'idle', 'ocr', 'clipboard',
  'discriminator.content', 'discriminator.risk', 'policy.browser', 'policy.safety', 'session.cadence'
] as const;

/**
 * What a package may do, one grant each. `read` and `write` are page actions, `upload` sends files (still only from
 * the upload allowlist), `origin:<https://host>` is a site the package may open, `slot:<name>` a capability slot it may
 * fill, `egress:remote` sends data off this machine, `code` runs code that Waymark cannot read as data.
 */
const PERMISSION = /^(?:read|write|upload|code|egress:remote|origin:https?:\/\/[a-z0-9.-]+(?::\d+)?|slot:[a-z.]+)$/;
export const permissionSchema = z.string().regex(PERMISSION, 'a permission is read, write, upload, code, egress:remote, origin:<https://host> or slot:<name>');
export type Permission = z.infer<typeof permissionSchema>;

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const id = z.string().regex(/^[a-z0-9](?:[a-z0-9._-]{0,78}[a-z0-9])?$/, 'an id is lower case letters, digits, dots, dashes and underscores');
/** A file of the package, relative to its folder: no absolute path, no "..". */
const relativeFile = z.string().min(1).max(200).refine(path => !/^(?:[/\\]|[A-Za-z]:)/.test(path) && !path.split(/[/\\]/).includes('..'), 'a file of the package, inside its folder');

const automation = z.object({
  /**
   * `workflow`: the step format of examples/workflows (tracks, guardrails); `batch`: a saved step sequence as written;
   * `recipe`: inputs, phases, checks and effects a person can pick, fill in, run or schedule (#94, recipe.ts).
   */
  format: z.enum(['workflow', 'batch', 'recipe']),
  steps: z.array(z.record(z.string(), z.unknown())).default([]),
  /** A .mjs file of the package that exports run(ctx). It is code: it runs only while its hash is trusted. */
  module: relativeFile.optional(),
  tracks: z.record(z.string(), z.unknown()).optional(),
  guardrails: z.record(z.string(), z.unknown()).optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  /** The site pack whose named targets the steps use (#129). */
  pack: id.optional(),
  /** `write` is what workflows and saved sequences say; a recipe says how far it goes, from `read` to `pay`. */
  effects: z.enum(['read', 'write', ...RECIPE_EFFECTS.slice(1)]).default('read'),
  recipe: recipeSchema.optional()
}).strict().superRefine((value, ctx) => {
  if ((value.format === 'recipe') !== Boolean(value.recipe)) ctx.addIssue({ code: 'custom', message: value.recipe ? 'only a recipe has a "recipe" section' : 'a recipe needs its "recipe" section' });
  if (!value.recipe) return;
  for (const problem of lintRecipe(value.recipe)) ctx.addIssue({ code: 'custom', path: ['recipe'], message: problem });
  if (value.effects !== highestEffect(value.recipe)) ctx.addIssue({ code: 'custom', path: ['effects'], message: `the phases go as far as "${highestEffect(value.recipe)}", so effects is "${highestEffect(value.recipe)}"` });
});

const capability = z.object({
  slot: z.enum(PACKAGE_SLOTS),
  /** The provider's id once loaded; the page and the slot setting name it. */
  provider: z.string().min(1).max(160),
  runtime: z.enum(['node', 'python', 'external-process']).default('node'),
  /** Where data goes. A remote provider is shown as such before it is installed and is never made active by itself. */
  dataEgress: z.enum(['local-only', 'remote']),
  egressNote: z.string().max(300).optional(),
  module: relativeFile.optional(),
  command: z.array(z.string().min(1).max(400)).min(1).optional(),
  timeoutMs: z.number().int().min(100).optional()
}).strict().refine(value => Boolean(value.module) !== Boolean(value.command), 'a capability names a module or a command, not both');

export const manifestSchema = z.object({
  schema: z.literal(1).default(1),
  kind: z.enum(PACKAGE_KINDS),
  id,
  version: z.string().regex(VERSION, 'a version is major.minor.patch'),
  name: z.string().min(1).max(120).optional(),
  description: z.string().min(1).max(600),
  author: z.string().max(120).optional(),
  /** The oldest Waymark that understands this package. */
  minWaymark: z.string().regex(VERSION).optional(),
  permissions: z.array(permissionSchema).default([]),
  /** Files the package carries besides its manifest; they are part of the hash. */
  files: z.array(relativeFile).default([]),
  automation: automation.optional(),
  capability: capability.optional(),
  sitePack: sitePackSchema.optional(),
  /** What a person reads of it in other languages: by language, each text of this manifest and its translation. A text without one stays as it is. */
  words: z.record(z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/), z.record(z.string().max(600), z.string().min(1).max(600))).optional(),
  /** Cards the package adds to the console, as data (#122). */
  ui: z.array(uiSlotCardSchema).optional()
}).strict().superRefine((value, ctx) => {
  const section = { automation: value.automation, capability: value.capability, 'site-pack': value.sitePack }[value.kind];
  if (!section) ctx.addIssue({ code: 'custom', message: `a ${value.kind} package needs its "${value.kind === 'site-pack' ? 'sitePack' : value.kind}" section` });
  for (const other of PACKAGE_KINDS.filter(kind => kind !== value.kind)) {
    if ({ automation: value.automation, capability: value.capability, 'site-pack': value.sitePack }[other]) ctx.addIssue({ code: 'custom', message: `a ${value.kind} package has no ${other} section` });
  }
  for (const { run } of value.automation?.recipe ? programsOf(value.automation.recipe) : []) {
    if (!isFullPath(run) && !value.files.includes(run)) ctx.addIssue({ code: 'custom', path: ['files'], message: `the program ${run} is not among the files of the package` });
  }
});
export type PackageManifest = z.infer<typeof manifestSchema>;

/** Reads a manifest, with every problem named. `own`: made on this computer, so the limits for somebody else's do not apply (foreignLimits.ts). */
export function parseManifest(raw: unknown, where: string, { own = false } = {}): PackageManifest {
  const parsed = manifestSchema.safeParse(raw);
  const problems = !parsed.success ? parsed.error.issues.map(issue => `${issue.path.join('.') || 'manifest'}: ${issue.message}`) : own ? [] : [...beyondForeignLimits(parsed.data), ...elsewhere(parsed.data)];
  if (parsed.success && !problems.length) return parsed.data;
  throw new Error(`${where}: ${problems.join('; ')}`);
}

/** A stranger's package runs what it brings along, whose hash a person has trusted, and nothing else on this computer. */
const elsewhere = ({ automation }: PackageManifest): string[] => (automation?.recipe ? programsOf(automation.recipe) : []).flatMap(({ run, interpreter, cwd }) => [run, interpreter ?? '', cwd ?? ''].filter(isFullPath))
  .map(path => `automation.recipe: ${path} is a place on somebody's computer, and a package from somebody else runs only the files it brings`);

/** Code is whatever Waymark would have to run rather than read: a module, a command or a program. */
export function hasCode(manifest: PackageManifest): boolean {
  return Boolean(manifest.automation?.module || manifest.capability?.module || manifest.capability?.command || manifest.automation?.recipe && programsOf(manifest.automation.recipe).length);
}

/** The permissions a package needs at least, whatever it declares: code, its slot, remote egress. */
export function requiredPermissions(manifest: PackageManifest): Permission[] {
  const needed = new Set<string>(manifest.permissions);
  if (hasCode(manifest)) needed.add('code');
  if (manifest.capability) needed.add(`slot:${manifest.capability.slot}`);
  if (manifest.capability?.dataEgress === 'remote') needed.add('egress:remote');
  if (manifest.automation && manifest.automation.effects !== 'read') needed.add('write');
  if (manifest.automation) needed.add('read');
  for (const item of manifest.automation?.recipe ? recipePermissions(manifest.automation.recipe) : []) needed.add(item);
  const { origins = [], hosts = [], short = [] } = manifest.sitePack ?? {};
  for (const origin of origins) needed.add(`origin:${origin}`);
  // Its links and its short links are opened as well, and a person reads that before they allow it.
  for (const host of [...hosts, ...short]) needed.add(`origin:https://${host}`);
  return [...needed].sort();
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]])) : item);

/** sha256 of the manifest (key order ignored) and every file it carries, by name. One changed byte changes it. */
export function packageHash(manifest: PackageManifest, files: Record<string, Buffer | string>): string {
  const hash = createHash('sha256').update('waymark-package\0').update(canonical(manifest)).update('\0');
  for (const name of Object.keys(files).sort()) hash.update(name).update('\0').update(files[name]).update('\0');
  return hash.digest('hex');
}

export function compareVersions(a: string, b: string): number {
  const parts = (value: string) => value.split(/[-+]/)[0].split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export interface ManifestDiff {
  from: string; to: string;
  /** Permissions the new version asks for that the installed one did not have, and those it no longer asks for. */
  addedPermissions: string[]; removedPermissions: string[];
  /** Top-level fields and section fields that changed, by path, e.g. "capability.dataEgress". */
  changed: string[];
  /** Files whose bytes differ, by name. */
  files: string[];
  codeChanged: boolean;
}

/** What a person reads before an update: every field and file that differs, and what the new version may do. */
export function diffManifests(before: PackageManifest, after: PackageManifest, filesBefore: Record<string, string> = {}, filesAfter: Record<string, string> = {}): ManifestDiff {
  const was = new Set(requiredPermissions(before)), now = new Set(requiredPermissions(after));
  const changed: string[] = [];
  const walk = (a: unknown, b: unknown, path: string) => {
    if (canonical(a) === canonical(b)) return;
    const plain = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value);
    if (plain(a) && plain(b) && path.split('.').length < 2) {
      for (const key of new Set([...Object.keys(a as object), ...Object.keys(b as object)])) walk((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
    } else changed.push(path);
  };
  walk(before, after, '');
  const files = [...new Set([...Object.keys(filesBefore), ...Object.keys(filesAfter)])].filter(name => filesBefore[name] !== filesAfter[name]).sort();
  return {
    from: before.version, to: after.version,
    addedPermissions: [...now].filter(item => !was.has(item)), removedPermissions: [...was].filter(item => !now.has(item)),
    changed: changed.filter(path => path !== 'version'), files,
    codeChanged: files.length > 0 && hasCode(after)
  };
}
