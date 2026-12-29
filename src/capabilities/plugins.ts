import type { ScrollRequest, WheelStep } from './providers/scrollPlan.js';
import { clickPointer, executePlan } from './execution/CdpExecutor.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { Page } from 'playwright-core';
import { WaymarkError } from '../errors.js';
import { clampDelay, POINTER_BUTTONS, type AppConfig, type BrowserPolicyModel, type CapabilityManifest, type CapabilityProvider, type ContentDiscriminator, type ContentScoreInput, type ContentScoreResult, type IdlePlanner, type IdleScene, type IdleStep, type PacingContext, type PacingModel, type PluginEntry, type PluginSlot, type PointerActor, type PointerInput, type PolicyPlanInput, type PolicyPlanResult, type RiskAssessInput, type RiskAssessResult, type RiskDiscriminator, type TrajectoryModel, type TrajectoryPoint, type TrajectoryRequest, type TypingCadenceOptions, type TypingModel, type TypingPlanRequest, type TypingStep } from '../core/options.js';
import { ContentDiscriminatorHeuristic, DeclarativePolicyBaseline, RiskDiscriminatorHeuristic } from './providers/discriminators.js';
import { PluginKeyboard } from './providers/HumanKeyboard.js';
import type { Delivery } from '../core/notifications.js';
import type { Notifier } from './notifier.js';
import { AdaptiveSessionCadence, type CadencePlan, type CadencePlanInput, type SessionCadence } from './providers/SessionCadence.js';
export type { PluginEntry, PluginSlot, TrajectoryModel, TrajectoryPoint, TrajectoryRequest };
import { fromRoot } from '../core/paths.js';
import type { CapabilityRegistry } from './CapabilityRegistry.js';
import { asChannel, isChannel } from './channelManifest.js';

/** One sample of a pointer path. `dt` is the pause in ms before moving to the next sample. */
/**
 * A pluggable pointer behaviour model. It only computes a path: the browser executes it
 * through its own input pipeline, so a model never receives the page, cookies or the DOM.
 */
type ModelManifest = { id: string; version?: string; description?: string; runtime?: CapabilityManifest['runtime'] };
function manifestOf(model: ModelManifest, fallback: string): CapabilityManifest {
  return { id: model.id, version: model.version ?? '0.0.0', kind: 'action', runtime: model.runtime ?? 'node', dataEgress: 'local-only', description: model.description ?? fallback };
}

/** A pacing model from a module: `{ manifest, delay(context) => ms }`. A broken model never blocks the agent: it waits 0 ms. */
export class PluginPacing implements PacingModel {
  readonly manifest: CapabilityManifest;
  constructor(private model: { manifest: ModelManifest; delay(context: PacingContext): number | Promise<number>; close?(): Promise<void> }) {
    this.manifest = manifestOf(model.manifest, 'Custom pacing model');
  }
  async delay(context: PacingContext): Promise<number> {
    try { return clampDelay(await this.model.delay(context)); }
    catch (error) { console.warn(`[waymark] pacing model ${this.manifest.id} failed: ${error instanceof Error ? error.message : error}`); return 0; }
  }
  async invoke(context: PacingContext): Promise<number> { return this.delay(context); }
  async close(): Promise<void> { await this.model.close?.(); }
}

/** An idle planner from a module: `{ manifest, plan(scene) => steps }`. A broken planner does nothing that tick. */
export class PluginIdle implements IdlePlanner {
  readonly manifest: CapabilityManifest;
  constructor(private model: { manifest: ModelManifest; plan(scene: IdleScene): IdleStep[] | Promise<IdleStep[]>; close?(): Promise<void> }) {
    this.manifest = manifestOf(model.manifest, 'Custom idle planner');
  }
  async plan(scene: IdleScene): Promise<IdleStep[]> {
    try { return await this.model.plan(scene); }
    catch (error) { console.warn(`[waymark] idle planner ${this.manifest.id} failed: ${error instanceof Error ? error.message : error}`); return []; }
  }
  async invoke(scene: IdleScene): Promise<IdleStep[]> { return this.plan(scene); }
  async close(): Promise<void> { await this.model.close?.(); }
}

const MAX_POINTS = 2000;
const MAX_DT = 250;

export class TrajectoryPointer implements PointerActor {
  readonly manifest: CapabilityManifest;
  /** A model draws the path only; Waymark presses the button. */
  readonly buttons = POINTER_BUTTONS;
  private positions = new WeakMap<Page, { x: number; y: number }>();

  constructor(private model: TrajectoryModel, private fallback: PointerActor) {
    this.manifest = {
      id: model.manifest.id, version: model.manifest.version ?? '0.0.0', kind: 'action',
      runtime: model.manifest.runtime ?? 'node', dataEgress: 'local-only',
      description: model.manifest.description ?? 'Custom pointer trajectory model'
    };
  }

  position(page: Page): { x: number; y: number } | undefined { return this.positions.get(page); }

  async invoke(input: PointerInput): Promise<void> {
    await this.move(input, 'click');
    await this.press(input);
  }

  async press(input: PointerInput): Promise<void> {
    if (input.signal?.aborted) { if (input.signal.reason instanceof WaymarkError) throw input.signal.reason; return; }
    const hold = Math.max(0, Math.min(400, Number(this.model.pressMs?.() ?? 45)));
    await clickPointer(input.page, input.x, input.y, Number.isFinite(hold) ? hold : 45, input.button);
  }

  async move(input: PointerInput, purpose: TrajectoryRequest['purpose'] = 'hover'): Promise<void> {
    const { page, x, y } = input;
    const from = this.positions.get(page) ?? { x: 0, y: 0 };
    let points: TrajectoryPoint[];
    try {
      points = sanitize(await this.model.trajectory({ from, to: { x, y }, viewport: page.viewportSize() ?? undefined, ...(input.target ? { target: input.target } : {}), purpose }));
    } catch (error) {
      // A broken model must not break the agent's action: fall back to the built-in path.
      console.warn(`[waymark] pointer model ${this.manifest.id} failed, using fallback: ${error instanceof Error ? error.message : error}`);
      await this.fallback.move(input);
      this.positions.set(page, { x, y });
      return;
    }
    const last = points.at(-1);
    if (!last || last.x !== x || last.y !== y) points.push({ x, y, dt: 0 });
    await executePlan(page, { kind: 'pointer', mode: 'plugin', points: points.map(p => ({ ...p, dt: p.dt ?? 0 })) },
      { signal: input.signal }, point => this.positions.set(page, point));
  }

  async close(): Promise<void> { await this.model.close?.(); }
}

function sanitize(points: unknown): TrajectoryPoint[] {
  if (!Array.isArray(points)) throw new Error('trajectory must return an array of {x, y, dt}');
  if (points.length > MAX_POINTS) throw new Error(`trajectory returned ${points.length} points (max ${MAX_POINTS})`);
  return points.map((point, index) => {
    const { x, y, dt } = (point ?? {}) as TrajectoryPoint;
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`trajectory point ${index} is not finite`);
    return { x, y, dt: Number.isFinite(dt) ? Math.max(0, Math.min(MAX_DT, dt!)) : 0 };
  });
}

type ProcessEntry = { id: string; command: string[]; version?: string; description?: string; timeoutMs?: number };

/** A long-lived child process answering one JSON line per request on stdin/stdout, matched by `id`. */
class JsonLineProcess {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;

  constructor(private entry: ProcessEntry, private defaultTimeoutMs: number) {}

  request<T>(payload: object): Promise<T> {
    const child = this.process();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.entry.id} timed out`)); }, this.entry.timeoutMs ?? this.defaultTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
    });
  }

  close(): void { this.child?.kill(); this.child = undefined; }

  private process(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) return this.child;
    const [command, ...args] = this.entry.command;
    const child = spawn(command, args, { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    createInterface({ input: child.stdout }).on('line', line => {
      let message: { id?: number; error?: string };
      try { message = JSON.parse(line); } catch { return; }
      const waiter = message.id === undefined ? undefined : this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id!);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(message.error));
      else waiter.resolve(message);
    });
    child.stderr.on('data', chunk => process.stderr.write(`[${this.entry.id}] ${chunk}`));
    const failAll = (reason: string) => { for (const [id, waiter] of this.pending) { clearTimeout(waiter.timer); waiter.reject(new Error(reason)); this.pending.delete(id); } };
    child.on('exit', code => failAll(`model process exited (${code})`));
    child.on('error', error => failAll(error.message));
    this.child = child;
    return child;
  }
}

/** Pointer model in another process (e.g. Python): `{id, from, to, viewport, target?, purpose}` -> `{id, points, pressMs?}`. */
export class ProcessTrajectoryModel implements TrajectoryModel {
  readonly manifest: TrajectoryModel['manifest'];
  private process: JsonLineProcess;
  private lastPress = 45;

  constructor(entry: ProcessEntry) {
    this.manifest = { id: entry.id, version: entry.version, description: entry.description ?? `External pointer model: ${entry.command.join(' ')}`, runtime: 'external-process' };
    this.process = new JsonLineProcess(entry, 2000);
  }

  pressMs(): number { return this.lastPress; }

  async trajectory(request: TrajectoryRequest): Promise<TrajectoryPoint[]> {
    const reply = await this.process.request<{ points?: TrajectoryPoint[]; pressMs?: number }>(request);
    if (Number.isFinite(reply.pressMs)) this.lastPress = reply.pressMs!;
    if (!reply.points) throw new Error('model returned no points');
    return reply.points;
  }

  async close(): Promise<void> { this.process.close(); }
}

/** CAPTCHA/OCR solver in another process: `{id, image: <base64 PNG>}` -> `{id, text}`. Same contract as the ddddocr worker. */
export class ProcessOcrProvider implements CapabilityProvider<Buffer, { text: string }> {
  readonly manifest: CapabilityManifest;
  private process: JsonLineProcess;

  constructor(entry: ProcessEntry) {
    this.manifest = { id: entry.id, version: entry.version ?? '0.0.0', kind: 'challenge', runtime: 'external-process', dataEgress: 'local-only', description: entry.description ?? `External OCR solver: ${entry.command.join(' ')}` };
    this.process = new JsonLineProcess(entry, 15000);
  }

  async invoke(image: Buffer): Promise<{ text: string }> {
    const reply = await this.process.request<{ text?: unknown }>({ image: image.toString('base64') });
    if (typeof reply.text !== 'string' || reply.text.length > 128) throw new Error('solver returned an invalid answer');
    return { text: reply.text };
  }

  async close(): Promise<void> { this.process.close(); }
}

/** Pacing model in another process: `{id, context}` -> `{id, delayMs}`. */
export function processPacing(entry: ProcessEntry): PluginPacing {
  const process = new JsonLineProcess(entry, 1000);
  return new PluginPacing({
    manifest: { id: entry.id, version: entry.version, description: entry.description ?? `External pacing model: ${entry.command.join(' ')}`, runtime: 'external-process' },
    delay: async context => (await process.request<{ delayMs?: number }>({ context })).delayMs ?? 0,
    close: async () => process.close()
  });
}

/** Idle planner in another process: `{id, scene}` -> `{id, steps}`. */
export function processIdle(entry: ProcessEntry): PluginIdle {
  const process = new JsonLineProcess(entry, 1000);
  return new PluginIdle({
    manifest: { id: entry.id, version: entry.version, description: entry.description ?? `External idle planner: ${entry.command.join(' ')}`, runtime: 'external-process' },
    plan: async scene => (await process.request<{ steps?: IdleStep[] }>({ scene })).steps ?? [],
    close: async () => process.close()
  });
}


export function processContentDiscriminator(entry: ProcessEntry): ContentDiscriminator {
  const proc = new JsonLineProcess(entry, 3000);
  const fallback = new ContentDiscriminatorHeuristic();
  const manifest: CapabilityManifest = { id: entry.id, version: entry.version ?? '0.0.0', kind: 'discriminator', runtime: 'external-process', dataEgress: 'local-only', description: entry.description ?? `External content discriminator: ${entry.command.join(' ')}` };
  const scoreContent = async (input: ContentScoreInput): Promise<ContentScoreResult> => {
    try { return await proc.request<ContentScoreResult>({ input }); }
    catch { return fallback.scoreContent(input); }
  };
  return { manifest, scoreContent, invoke: scoreContent, close: async () => proc.close() };
}

export function processRiskDiscriminator(entry: ProcessEntry): RiskDiscriminator {
  const proc = new JsonLineProcess(entry, 3000);
  const fallback = new RiskDiscriminatorHeuristic();
  const manifest: CapabilityManifest = { id: entry.id, version: entry.version ?? '0.0.0', kind: 'discriminator', runtime: 'external-process', dataEgress: 'local-only', description: entry.description ?? `External risk discriminator: ${entry.command.join(' ')}` };
  const assessRisk = async (input: RiskAssessInput): Promise<RiskAssessResult> => {
    try { return await proc.request<RiskAssessResult>({ input }); }
    catch { return fallback.assessRisk(input); }
  };
  return { manifest, assessRisk, invoke: assessRisk, close: async () => proc.close() };
}

export function processPolicyModel(entry: ProcessEntry): BrowserPolicyModel {
  const proc = new JsonLineProcess(entry, 5000);
  const fallback = new DeclarativePolicyBaseline();
  const manifest: CapabilityManifest = { id: entry.id, version: entry.version ?? '0.0.0', kind: 'policy', runtime: 'external-process', dataEgress: 'local-only', description: entry.description ?? `External policy model: ${entry.command.join(' ')}` };
  const planSteps = async (input: PolicyPlanInput): Promise<PolicyPlanResult> => {
    try { return await proc.request<PolicyPlanResult>({ input }); }
    catch { return fallback.planSteps(input); }
  };
  return { manifest, planSteps, invoke: planSteps, close: async () => proc.close() };
}

/** Reading cadence in another process: `{id, input}` -> plan, `{id, outcome}` -> ack; the built-in plans when it fails. */
export function processSessionCadence(entry: ProcessEntry): SessionCadence {
  const proc = new JsonLineProcess(entry, 2000);
  const fallback = new AdaptiveSessionCadence();
  const manifest: CapabilityManifest = { id: entry.id, version: entry.version ?? '0.0.0', kind: 'policy', runtime: 'external-process', dataEgress: 'local-only', description: entry.description ?? `External session cadence: ${entry.command.join(' ')}` };
  const planCadence = async (input: CadencePlanInput): Promise<CadencePlan> => {
    try { return await proc.request<CadencePlan>({ input }); }
    catch { return fallback.planCadence(input); }
  };
  const recordOutcome: SessionCadence['recordOutcome'] = async outcome => {
    fallback.recordOutcome(outcome);
    await proc.request({ outcome }).catch(() => undefined);
  };
  return { manifest, planCadence, recordOutcome, invoke: planCadence, close: async () => proc.close() };
}

/** Typing cadence model in another process (#14): `{id, request}` -> `{id, steps}` or `{id, typing}`. */
export function processKeyboard(entry: ProcessEntry, baseTyping?: Partial<TypingCadenceOptions>): PluginKeyboard {
  const proc = new JsonLineProcess(entry, entry.timeoutMs ?? 3000);
  const model: TypingModel = {
    manifest: { id: entry.id, version: entry.version, description: entry.description ?? `External keyboard cadence model: ${entry.command.join(' ')}`, runtime: 'external-process' },
    planTyping: async (request: TypingPlanRequest) => {
      const reply = await proc.request<{ steps?: TypingStep[]; typing?: Partial<TypingCadenceOptions> }>({ request });
      if (Array.isArray(reply.steps)) return reply.steps;
      if (reply.typing && typeof reply.typing === 'object') return reply.typing;
      throw new Error('keyboard model returned neither steps nor typing config');
    },
    close: async () => proc.close()
  };
  return new PluginKeyboard(model, baseTyping);
}

/** Notices sent by another process (#111): `{id, notice, channel}` -> a Delivery. There is nobody to fall back to. */
export function processNotifier(entry: ProcessEntry): Notifier {
  const proc = new JsonLineProcess(entry, 15_000);
  const manifest: CapabilityManifest = { id: entry.id, version: entry.version ?? '0.0.0', kind: 'notification', runtime: 'external-process', dataEgress: 'remote', description: entry.description ?? `External notifier: ${entry.command.join(' ')}` };
  const notify: Notifier['notify'] = async (notice, channel) => await proc.request<Delivery>({ notice, channel });
  return { manifest, notify, invoke: ({ notice, channel }) => notify(notice, channel), close: async () => proc.close() };
}

function isTrajectoryModel(value: any): value is TrajectoryModel { return value && typeof value.trajectory === 'function' && value.manifest?.id; }
function isTypingModel(value: any): value is TypingModel { return value && typeof value.planTyping === 'function' && value.manifest?.id; }
function wrapSlotItem(item: any): any {
  if (!item || !item.manifest?.id || typeof item.invoke === 'function') return item;
  if (typeof item.planScroll === 'function') return { ...item, invoke: (request: ScrollRequest) => item.planScroll(request) };
  if (typeof item.scoreContent === 'function') return { ...item, invoke: (i: any) => item.scoreContent(i) };
  if (typeof item.assessRisk === 'function') return { ...item, invoke: (i: any) => item.assessRisk(i) };
  if (typeof item.planSteps === 'function') return { ...item, invoke: (i: any) => item.planSteps(i) };
  if (typeof item.notify === 'function') return { ...item, invoke: (i: any) => item.notify(i.notice, i.channel) };
  if (typeof item.planCadence === 'function') return { ...item, invoke: (i: any) => item.planCadence(i) };
  return item;
}

function isProvider(value: any): value is CapabilityProvider { return value && typeof value.invoke === 'function' && value.manifest?.id; }
function isPacingModel(value: any): boolean { return value && typeof value.delay === 'function' && value.manifest?.id; }
function isIdlePlanner(value: any): boolean { return value && typeof value.plan === 'function' && value.manifest?.id; }

/**
 * Loads `capabilities.plugins` from config. A module may export (default or `providers`) a TrajectoryModel,
 * a full CapabilityProvider, an array of them, or a factory `({ config }) => ...` returning any of those.
 */
function buildProcessProvider(entry: ProcessEntry & { kind?: PluginSlot }, fallbackPointer: PointerActor, config?: AppConfig): CapabilityProvider<any, any> {
  if (entry.kind === 'scroll') {
    const proc = new JsonLineProcess(entry, entry.timeoutMs ?? 1000);
    const planScroll = async (request: ScrollRequest) => (await proc.request<{steps: WheelStep[]}>({request})).steps;
    const manifest = manifestOf({ ...entry, runtime: 'external-process' }, 'External scroll model');
    const provider = {manifest, planScroll, invoke:planScroll, close:async () => proc.close()};
    return provider;
  }
  if (entry.kind === 'keyboard') return processKeyboard(entry, config?.browser.typing);
  if (entry.kind === 'ocr') return new ProcessOcrProvider(entry);
  if (entry.kind === 'pacing') return processPacing(entry);
  if (entry.kind === 'idle') return processIdle(entry);
  if (entry.kind === 'discriminator.content') return processContentDiscriminator(entry);
  if (entry.kind === 'discriminator.risk') return processRiskDiscriminator(entry);
  if (entry.kind === 'policy.browser') return processPolicyModel(entry);
  if (entry.kind === 'session.cadence') return processSessionCadence(entry);
  if (entry.kind === 'notifier') return processNotifier(entry);
  return new TrajectoryPointer(new ProcessTrajectoryModel(entry), fallbackPointer);
}

/** A loaded provider and the model under it (a pointer model, typing model, ...), which a try-out can call without a page. */
export interface LoadedProvider { provider: CapabilityProvider<any, any>; model: any }

/** What a plugin module exports: default or `providers`, one or a list, or a factory `({ config }) => ...`. */
async function exportsOf(module: any, config: AppConfig): Promise<any[]> {
  let exported = module.default ?? module.providers ?? module;
  if (typeof exported === 'function' && !isTrajectoryModel(exported) && !isTypingModel(exported) && !isProvider(exported)) exported = await exported({ config });
  return Array.isArray(exported) ? exported : [exported];
}

/** The providers a plugin module exports, each in the form its slot takes. */
export async function providersFromModule(module: any, fallbackPointer: PointerActor, config: AppConfig, instrument?: (item: any) => any): Promise<LoadedProvider[]> {
  return providersOf(await exportsOf(module, config), fallbackPointer, config, instrument);
}

function providersOf(exported: any[], fallbackPointer: PointerActor, config: AppConfig, instrument: (item: any) => any = item => item): LoadedProvider[] {
  return exported.map(rawItem => {
    if (isChannel(rawItem)) throw new Error(`${rawItem.manifest.id} is a channel and fills no slot; name its module in capabilities.plugins`);
    const item = instrument(wrapSlotItem(rawItem));
    if (isTrajectoryModel(item)) return { provider: new TrajectoryPointer(item, fallbackPointer), model: item };
    if (isTypingModel(item)) return { provider: new PluginKeyboard(item, config.browser.typing), model: item };
    if (isPacingModel(item)) return { provider: new PluginPacing(item), model: item };
    if (isIdlePlanner(item)) return { provider: new PluginIdle(item), model: item };
    if (isProvider(item)) return { provider: item, model: item };
    throw new Error('export a TrajectoryModel ({ manifest, trajectory }), a TypingModel ({ manifest, planTyping }), a pacing model ({ manifest, delay }), an idle planner ({ manifest, plan }) or a CapabilityProvider ({ manifest, invoke })');
  });
}

/** A provider in another process, for a slot. A pointer comes with its model, so it can be tried without a page. */
export function providerFromCommand(entry: ProcessEntry & { kind?: PluginSlot }, fallbackPointer: PointerActor, config?: AppConfig, instrument: <T extends object>(item: T) => T = item => item): LoadedProvider {
  if (!entry.kind || entry.kind === 'pointer') {
    const model = instrument(new ProcessTrajectoryModel(entry));
    return { provider: new TrajectoryPointer(model, fallbackPointer), model };
  }
  const provider = instrument(buildProcessProvider(entry, fallbackPointer, config));
  return { provider, model: provider };
}

export async function loadPlugins(config: AppConfig, registry: CapabilityRegistry, fallbackPointer: PointerActor): Promise<string[]> {
  const loaded: string[] = [];
  for (const entry of config.capabilities.plugins ?? []) {
    try {
      if ('command' in entry) {
        registry.register(buildProcessProvider(entry, fallbackPointer, config));
        loaded.push(entry.id);
        continue;
      }
      const module = await import(pathToFileURL(fromRoot(entry.module)).href);
      const exported = await exportsOf(module, config), channels = exported.filter(isChannel).map(asChannel);
      registry.channels.push(...channels);
      loaded.push(...channels.map(({ manifest }) => manifest.id));
      for (const { provider } of providersOf(exported.filter(item => !isChannel(item)), fallbackPointer, config)) {
        registry.register(provider);
        loaded.push(provider.manifest.id);
      }
    } catch (error) {
      console.warn(`[waymark] plugin ${'module' in entry ? entry.module : entry.id} not loaded: ${error instanceof Error ? error.message : error}`);
    }
  }
  return loaded;
}
