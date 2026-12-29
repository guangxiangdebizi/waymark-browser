import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { SYSTEM_ACTOR } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { followTrustedModules } from '../core/liveSettings.js';
import { WaymarkError } from '../errors.js';
import type { RunBefore, RunTrigger } from '../schedules/trigger.js';
import { breakerFor, type CircuitBreaker } from './CircuitBreaker.js';
import { AutomationRunner, type WorkflowRunResult } from './runner.js';
import { assertTrusted, discoverWorkflows, importTrusted, readWorkflow, type LoadedWorkflow, type SkippedManifest, type TrackKind, type WorkflowManifest, type WorkflowStepSpec } from './workflowManifests.js';

export type { TrackKind, WorkflowManifest, WorkflowStepSpec };
export { validateManifest } from './workflowManifests.js';
export interface WorkflowRunContext {
  runtime: BrowserRuntime; manifest: WorkflowManifest; dryRun: boolean; profileFor: (t: TrackKind) => string; dwell: () => Promise<number>;
  /** Aborted when a scheduled run is over its time or Waymark stops. A run somebody asked for has none. */
  signal?: AbortSignal;
  /** When that will be, in milliseconds since 1970: a module that ends before then decides itself what it keeps. */
  deadline?: number;
  /** A folder of this run, for files its result names. A schedule keeps it with the record of the run; otherwise it is a temporary one. */
  readonly folder: string;
  /** Of a schedule that comes after another one: the run of that one, with what it returned (docs/scheduled-workflows.md). */
  before?: RunBefore;
  /** Of a schedule that waits for files: those that came, with their full paths. */
  files?: string[];
}
export type { StepExecutionTrace, WorkflowRunResult } from './runner.js';
export { sampleLogNormalMs } from './runner.js';

/**
 * The entry point of workflow plugins (#7): finds them, reads their manifests and checks the trust of their code. Since
 * #125 it runs nothing itself: steps go to the one AutomationRunner (runner.ts), which plaza automations use too.
 */
export class PluginRuntime {
  readonly runner: AutomationRunner;
  /** Asked at every check, so that a hash added to the settings holds now, and one taken out as well. */
  private readonly trustedModules: () => string[];

  constructor(
    private readonly runtime: BrowserRuntime,
    challenges: ChallengeBroker,
    breaker: CircuitBreaker
  ) {
    this.runner = new AutomationRunner(runtime, challenges, breaker);
    // Followed from the start on: a hash added before the first check counts as well. Without settings nothing is trusted.
    this.trustedModules = followTrustedModules(runtime.getConfig?.() ?? { mode: 'server' }, (now, before) => runtime.audit?.record({ action: 'settings.reloaded', status: 'info', actor: SYSTEM_ACTOR,
      detail: { setting: 'ecosystem.trustedModules', added: now.filter(hash => !before.includes(hash)).length, removed: before.filter(hash => !now.includes(hash)).length } }));
  }

  pluginDirs(): string[] {
    const configured = this.runtime.getConfig().ecosystem?.pluginsDir;
    const dirs = [configured, './plugins', './examples/workflows'].filter((d): d is string => Boolean(d));
    return [...new Set(dirs.map(d => resolve(d)))];
  }

  scan(extraDirs: string[] = []): { plugins: WorkflowManifest[]; skipped: SkippedManifest[] } {
    return discoverWorkflows([...new Set([...extraDirs.map(d => resolve(d)), ...this.pluginDirs()])]);
  }

  async discover(extraDirs: string[] = []): Promise<WorkflowManifest[]> { return this.scan(extraDirs).plugins; }

  /** Finds a workflow by id or by manifest path. Nothing is executed: a code module is read and hashed only. */
  async load(nameOrId: string, extraDirs: string[] = []): Promise<LoadedWorkflow> {
    if (nameOrId.endsWith('.json') && existsSync(nameOrId)) return readWorkflow(resolve(nameOrId));
    if (nameOrId.endsWith('.mjs') && existsSync(nameOrId)) {
      const manifest = join(dirname(resolve(nameOrId)), basename(nameOrId, '.mjs') + '.json');
      if (existsSync(manifest)) return readWorkflow(manifest);
      throw new WaymarkError('USAGE', `${nameOrId} has no manifest. Add ${basename(manifest)} beside it with id, version and "module": "./${basename(nameOrId)}".`);
    }
    const found = this.scan(extraDirs).plugins.find(m => m.id === nameOrId);
    if (found?.source) return readWorkflow(found.source);
    throw new WaymarkError('USAGE', `Unknown workflow plugin "${nameOrId}". Run plugins {"action":"list"} to inspect discovered plugins.`);
  }

  isTrusted(workflow: LoadedWorkflow): boolean {
    return !workflow.module || this.trustedModules().some(hash => hash.toLowerCase() === workflow.module!.sha256);
  }

  /** The workflow with this id, when it is code this user trusts now; anything else is refused with the reason. */
  async trustedModule(id: string): Promise<LoadedWorkflow> {
    const workflow = await this.load(id);
    if (!workflow.module) throw new WaymarkError('USAGE', `Workflow "${id}" has no code module: its manifest names no "module".`, { reason: 'NO_CODE_MODULE', id });
    assertTrusted(workflow, this.trustedModules());
    return workflow;
  }

  /** Runs a trusted code module and gives back what it returns. `runtime` stands in for this one, e.g. to pace its visits. */
  async runModule(workflow: LoadedWorkflow, opts: { dryRun?: boolean; runtime?: BrowserRuntime; signal?: AbortSignal; deadline?: number; trusted?: string[]; folder?: () => string } & RunTrigger = {}): Promise<unknown> {
    const { manifest } = workflow, dryRun = Boolean(opts.dryRun);
    // A plaza package was checked by the registry against the hash a person trusted (`trusted`).
    const run = await importTrusted(workflow, opts.trusted ?? this.trustedModules()) as (ctx: WorkflowRunContext) => Promise<unknown>;
    let folder: string | undefined;
    return await run({ get folder() { return folder ??= opts.folder?.() ?? mkdtempSync(join(tmpdir(), 'waymark-run-')); }, runtime: opts.runtime ?? this.runtime, manifest, dryRun, profileFor: t => this.runner.selectProfile(manifest, t), dwell: () => this.runner.dwell(manifest, dryRun), ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.deadline ? { deadline: opts.deadline } : {}), ...(opts.before ? { before: opts.before } : {}), ...(opts.files ? { files: opts.files } : {}) });
  }

  selectProfile(manifest: WorkflowManifest, track: TrackKind): string { return this.runner.selectProfile(manifest, track); }

  async run(nameOrId: string, opts: { dryRun?: boolean; extraDirs?: string[] } = {}): Promise<WorkflowRunResult> {
    const workflow = await this.load(nameOrId, opts.extraDirs);
    if (workflow.module) return { ok: true, id: workflow.manifest.id, dryRun: Boolean(opts.dryRun), traces: [], customResult: await this.runModule(workflow, { dryRun: opts.dryRun }) };
    return this.runner.runWorkflow(workflow.manifest, { dryRun: opts.dryRun });
  }
}

const instances = new WeakMap<BrowserRuntime, { breaker: CircuitBreaker; runtime: PluginRuntime }>();

/** One plugin runtime for each browser runtime, shared by the MCP tool and the scheduler. */
export function pluginsOf(runtime: BrowserRuntime, challenges: ChallengeBroker): { breaker: CircuitBreaker; runtime: PluginRuntime } {
  let pair = instances.get(runtime);
  if (!pair) {
    const breaker = breakerFor(runtime.audit);
    instances.set(runtime, pair = { breaker, runtime: new PluginRuntime(runtime, challenges, breaker) });
  }
  return pair;
}
