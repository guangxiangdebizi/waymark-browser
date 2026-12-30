import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { FileMemo } from '../../core/fileMemo.js';
import { compareVersions, packageHash, parseManifest, type PackageManifest, type Permission } from '../../core/plaza/manifest.js';
import { discoverWorkflows, readWorkflow, type WorkflowManifest } from '../workflowManifests.js';

/**
 * Where plaza packages come from (#125), in order: built in, then local folders. Every source only reads: a listed
 * package's code is hashed, never run. A public index stays out until signing and review exist; a private Git index is
 * a local folder that the owner keeps checked out.
 */

export type SourceKind = 'builtin' | 'folder' | 'import';
export interface PlazaPackage {
  manifest: PackageManifest;
  /** The package's own files, by the name its manifest uses. */
  files: Record<string, Buffer>;
  hash: string;
  source: PackageSource;
}
/**
 * `own`: made on this computer (a saved step sequence, or a package in recipes/local), so it may ask for as much as its owner likes (core/plaza/foreignLimits.ts).
 * `given`: of a script of one's own, the words of its line that became first answers. They lie beside the manifest, because one with a field that an earlier Waymark does not know would be refused there.
 */
export interface PackageSource { kind: SourceKind; where: string; own?: true; given?: string[] }
export interface SkippedPackage { where: string; reason: string }

export const MANIFEST_FILE = 'waymark-package.json', LINE_FILE = 'line.json';
const SIDE_MANIFEST = /\.waymark\.json$/;

/** Packages as they are listed. Each is read again when one of its files has changed; what is installed of it is a copy with a hash of its own (registry.ts). */
const listed = new FileMemo<PlazaPackage>();

/** Reads a package: its manifest and each file it names, which must stay inside its folder (links resolved). */
export function readPackage(manifestPath: string, kind: SourceKind, own = false, goesBy = (path: string) => path): PlazaPackage {
  const manifest = parseManifest(JSON.parse(readFileSync(goesBy(manifestPath), 'utf8').replace(/^\uFEFF/, '')), manifestPath, { own });
  const root = realpathSync(dirname(manifestPath));
  const files: Record<string, Buffer> = {};
  for (const name of manifest.files) {
    const path = realpathSync(goesBy(resolve(root, name)));
    if (!path.startsWith(root + sep)) throw new Error(`${manifestPath}: ${name} is outside the package folder`);
    files[name] = readFileSync(path);
  }
  const line = own && goesBy(join(root, LINE_FILE)), given = line && existsSync(line) ? JSON.parse(readFileSync(line, 'utf8')) as string[] : undefined;
  return { manifest, files, hash: packageHash(manifest, files), source: { kind, where: manifestPath, ...(own ? { own } : {}), ...(given ? { given } : {}) } };
}

/** Packages in one folder: `waymark-package.json` in it or in each subfolder, and `<name>.waymark.json` beside its files. */
export function folderPackages(folder: string, kind: SourceKind = 'folder', own = false): { packages: PlazaPackage[]; skipped: SkippedPackage[] } {
  const packages: PlazaPackage[] = [], skipped: SkippedPackage[] = [];
  if (!existsSync(folder)) return { packages, skipped };
  const candidates: string[] = [];
  const look = (dir: string) => {
    for (const name of readdirSync(dir).sort()) if (name === MANIFEST_FILE || SIDE_MANIFEST.test(name)) candidates.push(join(dir, name));
  };
  look(folder);
  for (const name of readdirSync(folder).sort()) {
    const dir = join(folder, name);
    if (statSync(dir).isDirectory() && existsSync(join(dir, MANIFEST_FILE))) candidates.push(join(dir, MANIFEST_FILE));
  }
  for (const where of candidates) {
    try { packages.push(listed.get(`${kind} ${own} ${where}`, goesBy => readPackage(where, kind, own, goesBy))); } catch (error) { skipped.push({ where, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { packages, skipped };
}

const origins = (urls: Array<unknown>): Permission[] => [...new Set(urls.flatMap(url => {
  try { const parsed = new URL(String(url)); return /^https?:$/.test(parsed.protocol) ? [`origin:${parsed.origin}`] : []; } catch { return []; }
}))].sort();

/**
 * A workflow plugin (#7) as a package, unchanged: the same steps, tracks, guardrails and module. Its id gets the
 * prefix `workflow.` so it cannot take the place of a package of the same name.
 */
export function workflowPackage(manifestPath: string, goesBy = (path: string) => path): PlazaPackage {
  const { manifest: workflow, module } = readWorkflow(manifestPath, goesBy);
  const writes = (workflow.steps ?? []).some(step => step.track === 'write');
  const files: Record<string, Buffer> = module ? { [workflow.module!.replace(/^\.\//, '')]: module.code } : {};
  const manifest = parseManifest({
    kind: 'automation', id: `workflow.${workflow.id.toLowerCase()}`, version: workflow.version, description: workflow.description,
    permissions: [...origins((workflow.steps ?? []).map(step => step.url).filter(Boolean)), ...(writes ? ['write'] : [])],
    files: Object.keys(files),
    automation: {
      format: 'workflow', steps: workflow.steps ?? [], tracks: workflow.tracks, guardrails: workflow.guardrails,
      effects: writes || module ? 'write' : 'read', ...(module ? { module: Object.keys(files)[0] } : {})
    }
  }, manifestPath);
  return { manifest, files, hash: packageHash(manifest, files), source: { kind: 'import', where: manifestPath } };
}

/** Read-only steps may run unattended (src/schedules/browser.ts); anything else is a write automation. */
const READ_ONLY = new Set(['navigate', 'read', 'snapshot', 'wait', 'wait_jitter', 'scroll']);

/** A saved step sequence as a package, its steps exactly as saved. A read-only one is also a schedule recipe. */
export function savedScriptPackage(script: { name: string; description?: string; steps: Array<Record<string, unknown>> }, where: string): PlazaPackage {
  const writes = script.steps.some(step => !READ_ONLY.has(String(step.kind)));
  const manifest = parseManifest({
    kind: 'automation', id: `script.${script.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`, version: '1.0.0',
    description: script.description || `Saved steps “${script.name}”`,
    permissions: [...origins(script.steps.filter(step => step.kind === 'navigate').map(step => step.url)), ...(writes ? ['write'] : [])],
    automation: { format: 'batch', steps: script.steps, effects: writes ? 'write' : 'read' }
  }, where, { own: true });
  return { manifest, files: {}, hash: packageHash(manifest, {}), source: { kind: 'import', where, own: true } };
}

const saved = new FileMemo<{ packages: PlazaPackage[]; skipped: SkippedPackage[] }>();

/** The step sequences saved in this file. */
export function savedScripts(file: string): { packages: PlazaPackage[]; skipped: SkippedPackage[] } {
  try {
    return saved.get(file, goesBy => {
      if (!existsSync(goesBy(file))) return { packages: [], skipped: [] };
      const packages: PlazaPackage[] = [], skipped: SkippedPackage[] = [];
      for (const script of Object.values(JSON.parse(readFileSync(file, 'utf8')) as Record<string, Parameters<typeof savedScriptPackage>[0]>)) {
        try { packages.push(savedScriptPackage(script, `saved:${script.name}`)); } catch (error) { skipped.push({ where: `saved:${script.name}`, reason: error instanceof Error ? error.message : String(error) }); }
      }
      return { packages, skipped };
    });
  } catch (error) { return { packages: [], skipped: [{ where: 'saved scripts', reason: error instanceof Error ? error.message : String(error) }] }; }
}

/** Every workflow in these folders as a package; files that are not workflows are reported, not dropped silently. */
export function workflowPackages(dirs: string[]): { packages: PlazaPackage[]; skipped: SkippedPackage[] } {
  const { plugins, skipped } = discoverWorkflows(dirs);
  const packages: PlazaPackage[] = [];
  const left = skipped.map(item => ({ where: item.source, reason: item.reason }));
  for (const workflow of plugins as WorkflowManifest[]) {
    try { packages.push(listed.get(`workflow ${workflow.source}`, goesBy => workflowPackage(workflow.source!, goesBy))); } catch (error) { left.push({ where: workflow.source!, reason: error instanceof Error ? error.message : String(error) }); }
  }
  return { packages, skipped: left };
}

/** The first package of each id wins, in source order, so a local folder cannot shadow a built-in one by accident. */
export function mergeSources(lists: Array<{ packages: PlazaPackage[]; skipped: SkippedPackage[] }>): { packages: PlazaPackage[]; skipped: SkippedPackage[] } {
  const byId = new Map<string, PlazaPackage>(), skipped: SkippedPackage[] = [];
  for (const list of lists) {
    skipped.push(...list.skipped);
    for (const item of list.packages) {
      const held = byId.get(item.manifest.id);
      // A newer version from a later source is an update (a fixed site pack in the owner's folder); otherwise first wins.
      if (held && compareVersions(item.manifest.version, held.manifest.version) > 0) {
        skipped.push({ where: held.source.where, reason: `${item.manifest.id} ${held.manifest.version} is older than ${item.manifest.version} from ${basename(item.source.where)}` });
        byId.set(item.manifest.id, item);
      } else if (held) skipped.push({ where: item.source.where, reason: `${item.manifest.id} is already offered by ${basename(held.source.where)}` });
      else byId.set(item.manifest.id, item);
    }
  }
  return { packages: [...byId.values()], skipped };
}
