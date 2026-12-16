import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import type { ContentDiscriminator, RiskDiscriminator } from '../core/options.js';
import { WaymarkError } from '../errors.js';
import type { CircuitBreaker } from './CircuitBreaker.js';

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
  sites?: string[];
  topic?: string;
  ms?: number;
}

export interface WorkflowManifest {
  id: string;
  version: string;
  description: string;
  source?: string;
  tracks?: { readProfile?: string; writeProfile?: string; anonPool?: string[] };
  guardrails?: {
    maxWritesPerHour?: number;
    maxReadsPerRun?: number;
    dwellMsRange?: [number, number];
    contentMinScore?: number;
    haltOnChallenge?: boolean;
    haltOnLoggedOut?: boolean;
    haltOnRiskStates?: string[];
  };
  steps?: WorkflowStepSpec[];
}

export interface WorkflowPlugin { manifest: WorkflowManifest; run?: (ctx: WorkflowRunContext) => Promise<unknown> }
export interface WorkflowRunContext { runtime: BrowserRuntime; manifest: WorkflowManifest; dryRun: boolean; profileFor: (t: TrackKind) => string; dwell: () => Promise<number> }
export interface StepExecutionTrace { step: number; track: TrackKind; profile: string; kind: string; status: 'ok' | 'dry_run' | 'blocked' | 'halted'; detail?: unknown }

const WRITE_ACT_KINDS = new Set(['fill', 'type', 'paste', 'select']);
const ANON_DEFAULT = 'anon_pool';

/** Log-normal dwell generator matching human inter-action pacing bounds (#7). */
export function sampleLogNormalMs(range: [number, number] = [350, 1800]): number {
  const [min, max] = range;
  const u1 = Math.max(1e-6, Math.random()), u2 = Math.max(1e-6, Math.random());
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const median = Math.sqrt(Math.max(1, min) * Math.max(min, max));
  return Math.round(Math.max(min, Math.min(max, median * Math.exp(0.35 * z))));
}

function isMutatingStep(step: WorkflowStepSpec): boolean {
  return step.kind === 'act' && (!step.actKind || WRITE_ACT_KINDS.has(step.actKind) || (step.actKind === 'click' && /submit|post|reply|send|like|follow/i.test(step.text ?? '')));
}

export function validateManifest(raw: unknown, source: string): WorkflowManifest {
  if (!raw || typeof raw !== 'object') throw new Error(`Invalid manifest in ${source}`);
  const m = raw as Partial<WorkflowManifest>;
  if (!m.id || !m.version) throw new Error(`Manifest in ${source} needs string id and version`);
  return {
    id: String(m.id), version: String(m.version), description: String(m.description ?? m.id), source,
    tracks: m.tracks ?? {}, guardrails: m.guardrails ?? {}, steps: Array.isArray(m.steps) ? m.steps : []
  };
}

export class PluginRuntime {
  private readIdx = 0;

  constructor(
    private readonly runtime: BrowserRuntime,
    private readonly challenges: ChallengeBroker,
    private readonly breaker: CircuitBreaker
  ) {}

  pluginDirs(): string[] {
    const configured = this.runtime.getConfig().ecosystem?.pluginsDir;
    const dirs = [configured, './plugins', './examples/workflows'].filter((d): d is string => Boolean(d));
    return [...new Set(dirs.map(d => resolve(d)))];
  }

  async discover(extraDirs: string[] = []): Promise<WorkflowManifest[]> {
    const out: WorkflowManifest[] = [];
    const seen = new Set<string>();
    for (const dir of [...extraDirs.map(d => resolve(d)), ...this.pluginDirs()]) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith('.json') && !name.endsWith('.mjs')) continue;
        const loaded = await this.loadFile(join(dir, name)).catch(() => undefined);
        if (loaded && !seen.has(loaded.manifest.id)) { seen.add(loaded.manifest.id); out.push({ ...loaded.manifest, source: join(dir, name) }); }
      }
    }
    return out;
  }

  async load(nameOrId: string, extraDirs: string[] = []): Promise<WorkflowPlugin> {
    if (existsSync(nameOrId)) return await this.loadFile(resolve(nameOrId));
    for (const m of await this.discover(extraDirs)) {
      if (m.id === nameOrId && m.source) return await this.loadFile(m.source);
    }
    throw new WaymarkError('USAGE', `Unknown workflow plugin "${nameOrId}". Run plugins {"action":"list"} to inspect discovered plugins.`);
  }

  private async loadFile(filePath: string): Promise<WorkflowPlugin> {
    if (filePath.endsWith('.json')) {
      return { manifest: validateManifest(JSON.parse(readFileSync(filePath, 'utf8')), filePath) };
    }
    const mod = await import(pathToFileURL(filePath).href);
    const plugin = mod.default ?? mod;
    return { manifest: validateManifest(plugin.manifest ?? plugin, filePath), run: typeof plugin.run === 'function' ? plugin.run : undefined };
  }

  selectProfile(manifest: WorkflowManifest, track: TrackKind): string {
    const tracks = manifest.tracks ?? {};
    if (track === 'write') return tracks.writeProfile ?? 'default';
    const pool = tracks.anonPool?.length ? tracks.anonPool : [tracks.readProfile ?? ANON_DEFAULT];
    const picked = pool[this.readIdx % pool.length];
    this.readIdx++;
    return picked;
  }

  async run(nameOrId: string, opts: { dryRun?: boolean; extraDirs?: string[] } = {}): Promise<{ ok: boolean; id: string; dryRun: boolean; haltedReason?: string; traces: StepExecutionTrace[]; customResult?: unknown }> {
    const plugin = await this.load(nameOrId, opts.extraDirs);
    const dryRun = Boolean(opts.dryRun);
    const traces: StepExecutionTrace[] = [];
    const dwell = async () => { const ms = dryRun ? 0 : sampleLogNormalMs(plugin.manifest.guardrails?.dwellMsRange); if (ms > 0) await new Promise(r => setTimeout(r, ms)); return ms; };
    if (plugin.run) {
      const customResult = await plugin.run({ runtime: this.runtime, manifest: plugin.manifest, dryRun, profileFor: t => this.selectProfile(plugin.manifest, t), dwell });
      return { ok: true, id: plugin.manifest.id, dryRun, traces, customResult };
    }
    const g = plugin.manifest.guardrails ?? {};
    let readCount = 0;
    const steps = plugin.manifest.steps ?? [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i], track: TrackKind = step.track ?? 'read';
      const profile = this.selectProfile(plugin.manifest, track);
      if (track === 'read' && isMutatingStep(step)) {
        throw new WaymarkError('USAGE', `Step ${i} attempted mutating action "${step.actKind ?? step.kind}" on read track`, { reason: 'WRITE_BLOCKED_ON_READ_TRACK', step: i });
      }
      if (track === 'read' && g.maxReadsPerRun !== undefined && readCount >= g.maxReadsPerRun) {
        return { ok: false, id: plugin.manifest.id, dryRun, haltedReason: `maxReadsPerRun (${g.maxReadsPerRun}) reached`, traces };
      }
      if (track === 'write') {
        const cap = this.breaker.canWrite(profile, g.maxWritesPerHour);
        if (!cap.allowed) return { ok: false, id: plugin.manifest.id, dryRun, haltedReason: cap.reason, traces };
        const textOut = step.text ?? step.value ?? step.fields?.map(f => f.value).join(' ');
        if (textOut) {
          const score = await this.runtime.slotProvider<ContentDiscriminator>('discriminator.content').invoke({ url: step.url, text: textOut, topic: step.topic, action: step.actKind });
          const minScore = g.contentMinScore ?? 0.45;
          if (!score.allowAction || Math.min(score.quality, score.humanLikeness, score.relevance) < minScore) {
            traces.push({ step: i, track, profile, kind: step.kind, status: 'blocked', detail: score });
            return { ok: false, id: plugin.manifest.id, dryRun, haltedReason: `Content gate blocked: ${score.reasons.join('; ') || 'score below threshold'}`, traces };
          }
        }
      }
      if (dryRun) {
        traces.push({ step: i, track, profile, kind: step.kind, status: 'dry_run', detail: { url: step.url } });
        if (track === 'read') readCount++;
        continue;
      }
      const outcome = await this.executeStep(step, profile);
      traces.push({ step: i, track, profile, kind: step.kind, status: 'ok', detail: outcome });
      if (track === 'read') readCount++; else this.breaker.recordWrite(profile);
      const trip = await this.checkRisk(profile, step, outcome, g);
      if (trip) {
        this.breaker.trip(profile, trip.reason, trip.signals);
        return { ok: false, id: plugin.manifest.id, dryRun, haltedReason: trip.reason, traces };
      }
      if (i + 1 < steps.length) await dwell();
    }
    this.runtime.audit.record({ action: 'ecosystem.workflow_run', status: 'success', detail: { id: plugin.manifest.id, dryRun, steps: traces.length } });
    return { ok: true, id: plugin.manifest.id, dryRun, traces };
  }

  private async executeStep(step: WorkflowStepSpec, profile: string): Promise<Record<string, unknown>> {
    if (step.kind === 'sleep') { await new Promise(r => setTimeout(r, step.ms ?? 250)); return { sleptMs: step.ms ?? 250 }; }
    if (step.kind === 'auth_check') return await this.runtime.authStatus({ sites: step.sites, profile, mode: 'cookies' }) as unknown as Record<string, unknown>;
    if (step.kind === 'navigate' && step.url) return await this.runtime.navigateAction(undefined, 'url', step.url, { newTab: true, profile }) as Record<string, unknown>;
    if (step.kind === 'snapshot') return await this.runtime.snapshot(undefined) as unknown as Record<string, unknown>;
    if (step.kind === 'read') return await this.runtime.read(undefined) as unknown as Record<string, unknown>;
    return await this.runtime.act({ kind: step.actKind ?? 'click', ref: step.ref, selector: step.selector, text: step.text, value: step.value, fields: step.fields } as never) as Record<string, unknown>;
  }

  private async checkRisk(profile: string, step: WorkflowStepSpec, outcome: Record<string, unknown>, g: NonNullable<WorkflowManifest['guardrails']>): Promise<{ reason: string; signals: string[] } | undefined> {
    if (g.haltOnLoggedOut !== false && step.kind === 'auth_check' && Array.isArray(outcome.sites)) {
      const out = (outcome.sites as Array<{ site: string; state: string }>).find(s => s.state === 'logged_out');
      if (out) return { reason: `Account logged_out on ${out.site}`, signals: ['logged_out', out.site] };
    }
    const ch = outcome.challenge as { kind?: string } | undefined;
    if (g.haltOnChallenge !== false && ch?.kind && this.challenges.list().some(j => j.origin && ['detected', 'ai_recovery_required', 'human_required', 'human_takeover'].includes(j.status))) {
      return { reason: `Active challenge (${ch.kind}) interrupted workflow`, signals: [ch.kind] };
    }
    const text = typeof outcome.text === 'string' ? outcome.text : typeof outcome.snapshot === 'string' ? outcome.snapshot : '';
    const risk = await this.runtime.slotProvider<RiskDiscriminator>('discriminator.risk').invoke({
      url: String(outcome.url ?? step.url ?? ''), title: typeof outcome.title === 'string' ? outcome.title : undefined,
      text, challengeKind: ch?.kind
    });
    const haltStates = new Set(g.haltOnRiskStates ?? ['captcha', 'soft_block', 'shadowban']);
    if (risk.haltWrites || haltStates.has(risk.state)) {
      return { reason: `Risk state ${risk.state} on ${profile}`, signals: risk.signals };
    }
    return undefined;
  }
}
