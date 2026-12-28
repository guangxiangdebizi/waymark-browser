import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { FileMemo } from '../core/fileMemo.js';
import { WaymarkError } from '../errors.js';

export type TrackKind = 'read' | 'write';

export interface WorkflowStepSpec {
  id?: string;
  track?: TrackKind;
  kind: 'navigate' | 'snapshot' | 'read' | 'act' | 'auth_check' | 'sleep';
  url?: string;
  actKind?: 'click' | 'fill' | 'type' | 'paste' | 'press' | 'scroll' | 'select' | 'hover';
  ref?: string;
  selector?: string;
  text?: string;
  value?: string;
  fields?: Array<{ ref: string; value: string }>;
  /** false: the values fill a form and are not a text for readers, so nobody judges them (#294). */
  content?: boolean;
  sites?: string[];
  topic?: string;
  /** A named target of a site pack (#129), in place of ref/selector/text. */
  target?: string;
  /** read: the values saved under this name for the site of the page (#186), in place of its text. */
  extraction?: string;
  /** The site pack the target comes from; defaults to the workflow's pack. */
  pack?: string;
  ms?: number;
}

export interface WorkflowManifest {
  id: string;
  version: string;
  description: string;
  source?: string;
  /** A .mjs file next to the manifest that exports run(ctx). It runs only after the user trusted its hash. */
  module?: string;
  tracks?: { readProfile?: string; writeProfile?: string; anonPool?: string[] };
  guardrails?: {
    maxWritesPerHour?: number;
    maxReadsPerRun?: number;
    dwellMsRange?: [number, number];
    /** 0: no text is judged. */
    contentMinScore?: number;
    haltOnChallenge?: boolean;
    haltOnLoggedOut?: boolean;
    haltOnRiskStates?: string[];
  };
  steps?: WorkflowStepSpec[];
  /** The site pack the steps' named targets come from (#129). */
  pack?: string;
}

/** A discovered file that cannot be offered as a workflow, and why. */
export interface SkippedManifest { source: string; reason: string }
/** A loaded workflow. Code modules are only described here: their text is hashed, never evaluated. */
export interface LoadedWorkflow { manifest: WorkflowManifest; module?: { path: string; code: Buffer; sha256: string } }

export function validateManifest(raw: unknown, source: string): WorkflowManifest {
  if (!raw || typeof raw !== 'object') throw new Error(`Invalid manifest in ${source}`);
  const m = raw as Partial<WorkflowManifest>;
  if (!m.id || !m.version) throw new Error(`Manifest in ${source} needs string id and version`);
  if (m.module !== undefined && (typeof m.module !== 'string' || !m.module.endsWith('.mjs'))) throw new Error(`Manifest in ${source}: module must name a .mjs file`);
  return {
    id: String(m.id), version: String(m.version), description: String(m.description ?? m.id), source,
    tracks: m.tracks ?? {}, guardrails: m.guardrails ?? {}, steps: Array.isArray(m.steps) ? m.steps : [],
    ...(m.module ? { module: m.module } : {}), ...(typeof m.pack === 'string' ? { pack: m.pack } : {})
  };
}

/** Reads one manifest. The module it names must live in the manifest's own folder, links resolved. */
export function readWorkflow(manifestPath: string, goesBy = (path: string) => path): LoadedWorkflow {
  const text = readFileSync(goesBy(manifestPath));
  const manifest = validateManifest(JSON.parse(text.toString('utf8')), manifestPath);
  if (!manifest.module) return { manifest };
  const root = realpathSync(dirname(manifestPath));
  const path = realpathSync(goesBy(resolve(root, manifest.module)));
  if (!path.startsWith(root + sep)) throw new Error(`Manifest in ${manifestPath}: module is outside the manifest's folder`);
  const code = readFileSync(path);
  // The manifest is part of the hash: it picks the accounts and limits the code runs with.
  const sha256 = createHash('sha256').update(text).update('\0').update(code).digest('hex');
  return { manifest, module: { path, code, sha256 } };
}

/** What the lists show of a workflow, until its files change. One that runs is read and hashed for it (readWorkflow). */
const listed = new FileMemo<{ manifest: WorkflowManifest; module?: string }>();

/** Lists workflows from JSON manifests alone. No module is imported, so listing an untrusted folder is safe. */
export function discoverWorkflows(dirs: string[]): { plugins: WorkflowManifest[]; skipped: SkippedManifest[] } {
  const plugins = new Map<string, WorkflowManifest>(), skipped: SkippedManifest[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const names = readdirSync(dir).sort();
    const modules = new Set<string>();
    for (const name of names.filter(n => n.endsWith('.json'))) {
      const source = join(dir, name);
      try {
        const { manifest, module } = listed.get(source, goesBy => { const { manifest, module } = readWorkflow(source, goesBy); return { manifest, module: module?.path }; });
        if (module) modules.add(module);
        if (!plugins.has(manifest.id)) plugins.set(manifest.id, manifest);
      } catch (error) { skipped.push({ source, reason: error instanceof Error ? error.message : String(error) }); }
    }
    for (const name of names.filter(n => n.endsWith('.mjs'))) {
      const source = join(dir, name);
      if (!modules.has(realpathSync(source))) skipped.push({ source, reason: `No JSON manifest names this module. Add ${name.replace(/\.mjs$/, '.json')} with id, version and "module": "./${name}".` });
    }
  }
  return { plugins: [...plugins.values()], skipped };
}

/** Refuses code the user has not trusted, before any of it runs. */
export function assertTrusted({ manifest, module }: LoadedWorkflow, trusted: readonly string[] = []): void {
  if (!module || trusted.some(hash => hash.toLowerCase() === module.sha256)) return;
  throw new WaymarkError('ACTION_DENIED', `Workflow "${manifest.id}" runs code that this user has not trusted. Review ${module.path}, then add its hash to ecosystem.trustedModules in the settings file; it holds at once. Any change to the code or its manifest needs a new hash.`, { reason: 'CODE_NOT_TRUSTED', id: manifest.id, sha256: module.sha256 });
}

/**
 * Evaluates a trusted module from the very bytes that were hashed, so the file cannot change between check and run.
 * A data: module has no folder: relative and package imports fail, which keeps unhashed code out. node: built-ins work.
 */
export async function importTrusted(workflow: LoadedWorkflow, trusted: readonly string[] = []): Promise<(ctx: never) => Promise<unknown>> {
  const { module } = workflow;
  if (!module) throw new Error('This workflow has no code module');
  assertTrusted(workflow, trusted);
  const loaded = await import(`data:text/javascript;base64,${module.code.toString('base64')}`) as { run?: unknown; default?: { run?: unknown } };
  const run = loaded.run ?? loaded.default?.run;
  if (typeof run !== 'function') throw new Error(`Module ${module.path} exports no run function`);
  return run as (ctx: never) => Promise<unknown>;
}
