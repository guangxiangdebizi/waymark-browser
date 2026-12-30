import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { loadConfig } from '../../src/config.js';
import { TYPING_SPEED_TIERS, type TypingSpeedTier } from '../../src/core/options.js';
import { FixtureAdapter } from './adapters/fixtureForm.js';
import type { TaskAdapter } from './adapters/types.js';
import { WebArenaAdapter } from './adapters/webarena.js';
import type { AgentLimits } from './agent.js';
import { armById } from './arms.js';
import type { RetryPolicy } from './meter.js';
import type { PlanFile } from './plan.js';
import type { PriceTable } from './prices.js';
import { BILLING_BINDINGS, PROVIDER_KINDS, type ProviderKind } from './protocol.js';
import { loadGatewayConfig, OFFICIAL_HOSTS, resolveEndpoint, routeSeal } from './gateway/config.js';
import { GATEWAY_MAPPING_V1, mappingSha } from './gateway/normalize.js';
import { IMAGE_PIN } from './isolation/launch.js';
import { CHAT_PATH, fieldRecordSink, GatewayProvider, guardFor } from './providers/gateway.js';
import { OpenAIChatProvider } from './providers/openaiChat.js';
import { OpenAIResponsesProvider } from './providers/openaiResponses.js';
import { ScriptedProvider } from './providers/scripted.js';
import { FixturePolicy, scenarioCutTurns, SCENARIOS, type Scenario } from './providers/scriptedPolicy.js';
import type { ModelProvider, Sampling } from './providers/types.js';
import { FAULT_POINTS, type CrashHook } from './faults.js';
import { DOCKER_ENGINE, isSubstitute, type EngineSpec } from './webarena/engine.js';
import { parseLock, poolFor, type SiteLock } from './webarena/lock.js';
import { loadPinnedManifest, pinnedManifestPath } from './webarena/pin.js';
import { recordInChild } from './webarena/recorder.js';
import type { PlanCell } from './types.js';

/**
 * Run configuration: everything shared by all arms (limits, retry, sampling, wait budgets) lives here and in the
 * manifest. Review r6 §2.4: every value is checked against a closed list before anything starts (a typo such as
 * executor "browsre" is refused, not read as "not browser"), and the plan, the providers and the frozen price table
 * must cover each other exactly (preflight) before the first request.
 */

export type ProviderConfig =
  | { kind: 'scripted'; scenario?: Scenario }
  | { kind: 'openai-chat'; model: string; base_url?: string; api_key_env?: string; thinking?: 'enabled' | 'disabled'; timeout_ms?: number }
  | { kind: 'openai-responses'; model: string; base_url?: string; api_key_env?: string; cache_ttl?: '30m' | '12h'; timeout_ms?: number }
  /**
   * Company gateway (review r6 §8): its configuration is outside the repository (a file, or an environment variable
   * naming one). Review r7 §5 row 2: its field record is a shard log of the run (sealed), not a file beside it.
   */
  | { kind: 'gateway'; model: 'deepseek-flash'; config_env?: string; config_file?: string };

/** Protocol L2 freeze (review r6 §3): pacing is zero; the runtime's default pacing is another protocol. */
export interface WaitPolicy { settle_ms: number; pacing: 'zero'; typing_tier: TypingSpeedTier }

export const EXECUTORS = ['browser', 'sim'] as const;
export const ADAPTERS = ['fixture', 'webarena'] as const;

export interface RunConfig {
  executor: typeof EXECUTORS[number];
  adapter: typeof ADAPTERS[number];
  /** Plan model id -> provider. */
  providers: Record<string, ProviderConfig>;
  prices: string;
  limits: AgentLimits;
  retry: RetryPolicy;
  sampling: Sampling;
  wait_policy: WaitPolicy;
  max_attempts_per_cell: number;
  library?: string | null;
  capture?: boolean;
  /**
   * Review r7 §4: where the executor (agent loop and browser) runs. "in-process" (default): inside the session process.
   * "process": a separate child process with a minimal environment that talks to the session (the trusted coordinator)
   * only through the framed message channel on its stdio (isolation/). Review r8 §4.2 / §6.5: "container": one
   * disposable container per attempt (isolation/launch.ts ContainerLauncher), from a digest-pinned image, as a numeric
   * non-root user, on a fixed Docker context, never pulling; a browser executor needs a Chromium seccomp profile.
   */
  isolation?: { launcher: 'in-process' | 'process' } | ContainerIsolation;
  /** Required with adapter "webarena", refused otherwise. */
  webarena?: WebArenaConfig;
  test_hooks?: { crash?: CrashHook };
}

/** Run config of the WebArena adapter: a closed list. */
export interface WebArenaConfig {
  /** The site lock (webarena/lock.ts): images by id and every task's initial state. */
  lock: string;
  /** The container engine; default plain docker on the context "desktop-linux". Another command is a substitute (tests). */
  engine?: { command?: string[]; context?: string };
  /** "recorded": the official evaluator runs on a frozen copy of every end state; "off": the official column stays empty. */
  official: 'recorded' | 'off';
  /** Installed browser for the official evaluator ("chrome", "msedge"); null: Playwright's own Chromium. */
  official_browser?: 'chrome' | 'msedge' | null;
  /** Python of the pinned WebArena environment (NLTK, punkt) for one-character references (#27); null: they stay unavailable. */
  nltk_python?: string | null;
  nltk_data?: string | null;
  /** Also run tasks without a business rule (their business outcome is never judgeable). */
  official_only_tasks?: boolean;
}
export const WEBARENA_KEYS = ['lock', 'engine', 'official', 'official_browser', 'nltk_python', 'nltk_data', 'official_only_tasks'] as const;

function checkWebArena(p: Problems, raw: unknown, config: RunConfig): void {
  if (config.adapter !== 'webarena') { if (raw !== undefined) p.add('webarena is only for adapter "webarena"'); return; }
  if (!isObject(raw)) { p.add('adapter "webarena" needs webarena: { lock, official }'); return; }
  p.keys('webarena', raw, WEBARENA_KEYS);
  if (!nonEmpty(raw.lock)) p.add('webarena.lock must name a site lock file');
  p.oneOf('webarena.official', raw.official, ['recorded', 'off']);
  if (raw.official_browser !== undefined) p.oneOf('webarena.official_browser', raw.official_browser, ['chrome', 'msedge', null]);
  if (raw.official_only_tasks !== undefined && typeof raw.official_only_tasks !== 'boolean') p.add('webarena.official_only_tasks must be true or false');
  for (const key of ['nltk_python', 'nltk_data'] as const) if (raw[key] !== undefined && raw[key] !== null && !(typeof raw[key] === 'string' && isAbsolute(raw[key] as string))) p.add(`webarena.${key} must be an absolute path or null`);
  if (raw.engine !== undefined) {
    if (!isObject(raw.engine)) p.add('webarena.engine must be an object');
    else {
      p.keys('webarena.engine', raw.engine, ['command', 'context']);
      const { command, context } = raw.engine;
      if (command !== undefined && !(Array.isArray(command) && command.length && command.every(nonEmpty))) p.add('webarena.engine.command must be a non-empty list of strings');
      if (context !== undefined && !(typeof context === 'string' && /^[A-Za-z0-9._-]+$/.test(context))) p.add('webarena.engine.context must name a Docker context');
    }
  }
  // The isolated executor reaches the site through one tunnel to one /e/<token> entry with a closed header list; a
  // logged-in site at its own root needs more. Refused here rather than failing in every attempt.
  if (config.isolation && config.isolation.launcher !== 'in-process') p.add('isolation "process" and "container" do not carry adapter "webarena" yet (the tunnel knows one /e/<token> entry); use "in-process"');
}

/** Run config of the container launcher (review r8 §4.2): a closed list, nothing else reaches docker run. */
export interface ContainerIsolation {
  launcher: 'container';
  /** name@sha256:<64 hex>: the executor image, pinned. */
  image: string;
  /** Numeric non-root uid:gid inside the container. */
  user: string;
  /** Absolute path of the code copy inside the image (the executor entry is <code_root>/benchmarks/ablation/isolation/executor.ts). */
  code_root: string;
  /** The Docker context every docker command names (e.g. desktop-linux); never the CLI's current default. */
  context: string;
  /** Absolute host path of the Chromium seccomp profile (read by the daemon, not mounted); null only without a browser. */
  seccomp: string | null;
  memory?: string;
  cpus?: string;
  pids_limit?: number;
}
export const CONTAINER_ISOLATION_KEYS = ['launcher', 'image', 'user', 'code_root', 'context', 'seccomp', 'memory', 'cpus', 'pids_limit'] as const;

function checkIsolation(p: Problems, raw: unknown, executor: unknown): void {
  if (!isObject(raw)) { p.add('isolation must be an object'); return; }
  p.oneOf('isolation.launcher', raw.launcher, ['in-process', 'process', 'container']);
  if (raw.launcher !== 'container') { p.keys('isolation', raw, ['launcher']); return; }
  p.keys('isolation', raw, CONTAINER_ISOLATION_KEYS);
  if (!(typeof raw.image === 'string' && IMAGE_PIN.test(raw.image))) p.add('isolation.image must be pinned by digest (name@sha256:<64 hex>)');
  if (!(typeof raw.user === 'string' && /^[1-9]\d*:[1-9]\d*$/.test(raw.user))) p.add('isolation.user must be a numeric non-root uid:gid');
  if (!(typeof raw.code_root === 'string' && /^\/[\w/.-]+$/.test(raw.code_root) && !raw.code_root.includes('..'))) p.add('isolation.code_root must be an absolute path inside the image');
  if (!(typeof raw.context === 'string' && /^[A-Za-z0-9._-]+$/.test(raw.context))) p.add('isolation.context must name a Docker context (e.g. desktop-linux)');
  if (!('seccomp' in raw) || (raw.seccomp !== null && !(typeof raw.seccomp === 'string' && isAbsolute(raw.seccomp)))) p.add('isolation.seccomp must be an absolute host path of a seccomp profile, or null');
  if (raw.seccomp === null && executor !== 'sim') p.add('isolation.seccomp: a browser executor in a container needs a Chromium seccomp profile (review r8 §4.2: keep the browser sandbox)');
  if (raw.memory !== undefined && !(typeof raw.memory === 'string' && /^\d+[kmg]$/.test(raw.memory))) p.add('isolation.memory (e.g. "2g")');
  if (raw.cpus !== undefined && !(typeof raw.cpus === 'string' && /^\d+(\.\d+)?$/.test(raw.cpus))) p.add('isolation.cpus (e.g. "2")');
  if (raw.pids_limit !== undefined) p.int('isolation.pids_limit', raw.pids_limit, 64, 8192);
}

const here = fileURLToPath(new URL('.', import.meta.url));
export const repoRoot = resolve(here, '..', '..');

export const DEFAULT_RUN_CONFIG: Omit<RunConfig, 'providers'> = {
  executor: 'browser', adapter: 'fixture', prices: 'benchmarks/ablation/prices/2026-12-20.json',
  limits: { maxTurns: 40, maxToolCalls: 60, maxMicroActions: 80, timeBudgetMs: 300_000 },
  retry: { maxRetries: 2, backoffMs: [1000, 4000] },
  sampling: {},
  wait_policy: { settle_ms: 40, pacing: 'zero', typing_tier: 'instant' },
  max_attempts_per_cell: 3
};

export function fromRepo(path: string): string {
  return isAbsolute(path) ? path : resolve(repoRoot, path);
}

// ---------------------------------------------------------------------------------------------------------------
// Closed-list validation

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim().length > 0;

class Problems {
  readonly list: string[] = [];
  add(problem: string) { this.list.push(problem); }
  keys(where: string, value: Record<string, unknown>, allowed: readonly string[]) {
    for (const key of Object.keys(value)) if (!allowed.includes(key)) this.add(`${where}: unknown key ${JSON.stringify(key)} (allowed: ${allowed.join(', ')})`);
  }
  oneOf(where: string, value: unknown, allowed: readonly unknown[]) {
    if (!allowed.includes(value)) this.add(`${where} must be one of ${allowed.map(a => JSON.stringify(a)).join(', ')}, got ${JSON.stringify(value)}`);
  }
  int(where: string, value: unknown, min: number, max?: number) {
    if (!isInt(value, min, max)) this.add(`${where} must be a whole number from ${min}${max !== undefined ? ` to ${max}` : ''}, got ${JSON.stringify(value)}`);
  }
}

const PROVIDER_KEYS: Record<ProviderKind, readonly string[]> = {
  scripted: ['kind', 'scenario'],
  'openai-chat': ['kind', 'model', 'base_url', 'api_key_env', 'thinking', 'timeout_ms'],
  'openai-responses': ['kind', 'model', 'base_url', 'api_key_env', 'cache_ttl', 'timeout_ms'],
  gateway: ['kind', 'model', 'config_env', 'config_file']
};

function checkProvider(p: Problems, where: string, raw: unknown): void {
  if (!isObject(raw)) { p.add(`${where} must be an object`); return; }
  p.oneOf(`${where}.kind`, raw.kind, PROVIDER_KINDS);
  const kind = raw.kind as ProviderKind;
  if (!PROVIDER_KEYS[kind]) return;
  p.keys(where, raw, PROVIDER_KEYS[kind]);
  if (kind === 'scripted') { if (raw.scenario !== undefined) p.oneOf(`${where}.scenario`, raw.scenario, SCENARIOS); return; }
  if (kind === 'gateway') {
    p.oneOf(`${where}.model`, raw.model, ['deepseek-flash']);
    if ((raw.config_env === undefined) === (raw.config_file === undefined)) p.add(`${where}: exactly one of config_env and config_file`);
    if (raw.config_env !== undefined && !(typeof raw.config_env === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(raw.config_env))) p.add(`${where}.config_env must be an environment variable name`);
    if (raw.config_file !== undefined && !(typeof raw.config_file === 'string' && isAbsolute(raw.config_file))) p.add(`${where}.config_file must be an absolute path`);
    return;
  }
  if (!nonEmpty(raw.model)) p.add(`${where}.model must be a non-empty string`);
  if (raw.base_url !== undefined && !(typeof raw.base_url === 'string' && /^https?:\/\/[^\s]+$/.test(raw.base_url))) p.add(`${where}.base_url must be an http(s) address`);
  if (raw.api_key_env !== undefined && !(typeof raw.api_key_env === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(raw.api_key_env))) p.add(`${where}.api_key_env must be an environment variable name`);
  if (raw.timeout_ms !== undefined) p.int(`${where}.timeout_ms`, raw.timeout_ms, 1000, 600_000);
  if (kind === 'openai-chat' && raw.thinking !== undefined) p.oneOf(`${where}.thinking`, raw.thinking, ['enabled', 'disabled']);
  if (kind === 'openai-responses' && raw.cache_ttl !== undefined) p.oneOf(`${where}.cache_ttl`, raw.cache_ttl, ['30m', '12h']);
}

/** Every key and value of a run config against its closed list; throws with all problems, or returns the config with defaults. */
export function validateRunConfig(input: unknown): RunConfig {
  const p = new Problems();
  if (!isObject(input)) throw new Error('run config must be a JSON object');
  p.keys('run config', input, ['executor', 'adapter', 'providers', 'prices', 'limits', 'retry', 'sampling', 'wait_policy', 'max_attempts_per_cell', 'library', 'capture', 'isolation', 'webarena', 'test_hooks']);
  const raw = input as Partial<RunConfig>;
  const config = {
    ...DEFAULT_RUN_CONFIG, ...raw,
    limits: { ...DEFAULT_RUN_CONFIG.limits, ...raw.limits }, retry: { ...DEFAULT_RUN_CONFIG.retry, ...raw.retry },
    sampling: { ...raw.sampling }, wait_policy: { ...DEFAULT_RUN_CONFIG.wait_policy, ...raw.wait_policy }
  } as RunConfig;
  p.oneOf('executor', config.executor, EXECUTORS);
  p.oneOf('adapter', config.adapter, ADAPTERS);
  if (!isObject(config.providers) || !Object.keys(config.providers).length) p.add('providers must map each plan model id to a provider: { "<plan model id>": { "kind": ... } }');
  else for (const [model, spec] of Object.entries(config.providers)) checkProvider(p, `providers.${model}`, spec);
  if (!nonEmpty(config.prices)) p.add('prices must name a price table file');
  if (!isObject(raw.limits ?? {})) p.add('limits must be an object');
  p.keys('limits', config.limits as unknown as Record<string, unknown>, ['maxTurns', 'maxToolCalls', 'maxMicroActions', 'timeBudgetMs']);
  for (const key of ['maxTurns', 'maxToolCalls', 'maxMicroActions'] as const) p.int(`limits.${key}`, config.limits[key], 1, 10_000);
  p.int('limits.timeBudgetMs', config.limits.timeBudgetMs, 1, 24 * 3_600_000);
  p.keys('retry', config.retry as unknown as Record<string, unknown>, ['maxRetries', 'backoffMs']);
  p.int('retry.maxRetries', config.retry.maxRetries, 0, 10);
  if (!Array.isArray(config.retry.backoffMs) || !config.retry.backoffMs.length || config.retry.backoffMs.some(ms => !isInt(ms, 0, 600_000))) p.add('retry.backoffMs must be a non-empty list of whole milliseconds');
  p.keys('sampling', config.sampling as Record<string, unknown>, ['temperature', 'maxOutputTokens']);
  if (config.sampling.temperature !== undefined && !(typeof config.sampling.temperature === 'number' && config.sampling.temperature >= 0 && config.sampling.temperature <= 2)) p.add('sampling.temperature must be a number from 0 to 2');
  if (config.sampling.maxOutputTokens !== undefined) p.int('sampling.maxOutputTokens', config.sampling.maxOutputTokens, 1);
  p.keys('wait_policy', config.wait_policy as unknown as Record<string, unknown>, ['settle_ms', 'pacing', 'typing_tier']);
  p.int('wait_policy.settle_ms', config.wait_policy.settle_ms, 0, 5000);
  p.oneOf('wait_policy.pacing (protocol L2 freeze: pacing=zero; the runtime default pacing is another protocol)', config.wait_policy.pacing, ['zero']);
  p.oneOf('wait_policy.typing_tier', config.wait_policy.typing_tier, TYPING_SPEED_TIERS);
  p.int('max_attempts_per_cell', config.max_attempts_per_cell, 1, 10);
  if (config.library !== undefined && config.library !== null && !nonEmpty(config.library)) p.add('library must be a file name or null');
  if (config.capture !== undefined && typeof config.capture !== 'boolean') p.add('capture must be true or false');
  if (config.isolation !== undefined) checkIsolation(p, config.isolation, config.executor);
  checkWebArena(p, config.webarena, config);
  if (config.test_hooks !== undefined) {
    if (!isObject(config.test_hooks)) p.add('test_hooks must be an object');
    else {
      p.keys('test_hooks', config.test_hooks, ['crash']);
      const crash = config.test_hooks.crash as unknown;
      if (crash !== undefined && !(isObject(crash) && FAULT_POINTS.includes(crash.point as never) && isInt(crash.cell_order, 0) && isInt(crash.attempt, 1))) p.add('test_hooks.crash must be { point, cell_order, attempt[, occurrence] } with a known point');
    }
  }
  if (p.list.length) throw new Error(`Invalid run config (nothing was started): ${p.list.join('; ')}`);
  return config;
}

export function loadRunConfig(path: string): RunConfig {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (err) { throw new Error(`run config ${path} is not JSON: ${(err as Error).message}`); }
  return validateRunConfig(raw);
}

/** The price-table model a provider config is priced as (scripted is always "scripted"). */
export const pricedModelOf = (spec: ProviderConfig) => spec.kind === 'scripted' ? 'scripted' : spec.model;

/**
 * A gateway provider may send only when its configuration (outside the repository) is complete: file, keys, endpoint
 * and credential variables set, https, not an official host, allowed path, mapping version and digest equal to the
 * client's, spend cap, authorization record (review r6 §8 G1). Throws before anything is sent.
 */
export function gatewayPreflight(spec: Extract<ProviderConfig, { kind: 'gateway' }>, env: NodeJS.ProcessEnv = process.env): void {
  const g = loadGatewayConfig(spec, repoRoot, env);
  if (g.transport !== 'https') throw new Error('a loopback-stub gateway route is for offline tests only; a run needs the https route');
  if (g.model !== spec.model) throw new Error(`gateway route is for ${g.model}, the run config says ${spec.model}`);
  if (g.mapping_version !== GATEWAY_MAPPING_V1.version || g.mapping_sha !== mappingSha(GATEWAY_MAPPING_V1)) throw new Error('gateway usage mapping drift: the route names another mapping version');
  if (!g.authorization) throw new Error(`gateway route ${g.route_id} has no authorization record for real calls`);
  if (!env[g.credential_ref]) throw new Error(`${g.credential_ref} is not set`);
  resolveEndpoint(g, CHAT_PATH, env);
  // Review r8 §4.1: a restart re-reads the route's spend ledger; a halted route or a ledger that does not hold
  // together starts nothing.
  const guard = guardFor(g), halted = guard.haltReason(), problems = guard.audit();
  if (halted) throw new Error(`gateway route ${g.route_id} is halted (${halted}); a new authorisation and spend ledger are needed`);
  if (problems.length) throw new Error(`the spend ledger of route ${g.route_id} does not hold together: ${problems.slice(0, 3).join('; ')}`);
}

/** The gateway routes of a run config, each with its spend guard (whose halt records stop the batch, review r8 §5 row 2). */
export function gatewayRoutes(config: RunConfig): Array<{ model: string; route_id: string; haltReason: () => string | null }> {
  return Object.entries(config.providers).flatMap(([model, spec]) => {
    if (spec.kind !== 'gateway') return [];
    const g = loadGatewayConfig(spec, repoRoot), guard = guardFor(g);
    return [{ model, route_id: g.route_id, haltReason: () => guard.haltReason() }];
  });
}

/**
 * Plan, providers and prices must cover each other exactly before anything is paid for (review r6 §2.2, §2.4): every
 * plan model has a provider and every provider is for a plan model; every provider's model is in the frozen price
 * table under the product its kind is bound to (protocol BILLING_BINDINGS); a replay arm needs a library; the
 * self-test executor only runs with scripted providers.
 */
export function preflight(config: RunConfig, plan: PlanFile, table: PriceTable): void {
  const problems: string[] = [];
  const models = new Set(plan.config.models), configured = new Set(Object.keys(config.providers));
  for (const model of models) if (!configured.has(model)) problems.push(`plan model ${JSON.stringify(model)} has no provider`);
  for (const model of configured) if (!models.has(model)) problems.push(`provider ${JSON.stringify(model)} is not a model of the plan`);
  for (const [model, spec] of Object.entries(config.providers)) {
    const priced = pricedModelOf(spec), entry = table.models[priced], bound = BILLING_BINDINGS[spec.kind].price_provider;
    if (!entry) problems.push(`${model}: price table ${table.version} has no ${priced}`);
    else if (entry.provider !== bound) problems.push(`${model}: ${spec.kind} is bound to price product "${bound}", the table prices ${priced} as "${entry.provider}"`);
    if (config.executor === 'sim' && spec.kind !== 'scripted') problems.push(`${model}: the self-test executor only runs scripted providers`);
    if (spec.kind === 'gateway') { try { gatewayPreflight(spec); } catch (err) { problems.push(`${model}: ${(err as Error).message}`); } }
    // Review r7 §5 row 2: no generic direct connection. A direct provider names its endpoint and key variable itself,
    // and DeepSeek is reached only through the company gateway provider (decision 6), never its official host.
    if (spec.kind === 'openai-chat' || spec.kind === 'openai-responses') {
      if (!spec.base_url || !spec.api_key_env) problems.push(`${model}: ${spec.kind} has no default endpoint or key variable; name base_url and api_key_env`);
      let host = '';
      try { host = spec.base_url ? new URL(spec.base_url).hostname : ''; } catch { problems.push(`${model}: base_url is not an address`); }
      if (spec.kind === 'openai-chat' && OFFICIAL_HOSTS[0].test(host)) problems.push(`${model}: DeepSeek is reached only through the company gateway provider (kind "gateway"), never ${host} directly (decision 6)`);
    }
  }
  if (plan.config.arms.some(id => armById(id).replay) && !config.library) problems.push('the plan has a replay arm (L3) but the run config names no frozen library');
  if (problems.length) throw new Error(`Refusing to start (nothing was sent): ${problems.join('; ')}`);
}

export interface AdapterOptions { journalPath?: string; recordDir?: string; hooks?: { beforeCommit?: () => Promise<void> } }

/** The site lock and engine of a webarena run config, read once per session (the bytes read are the bytes frozen). */
export interface WebArenaSetup { bytes: Buffer; lock: SiteLock; sha256: string; engine: EngineSpec }

export function webarenaSetup(config: RunConfig): WebArenaSetup | null {
  if (config.adapter !== 'webarena') return null;
  const w = config.webarena!, bytes = readFileSync(fromRepo(w.lock)), { lock, sha256 } = parseLock(bytes);
  const engine: EngineSpec = { command: w.engine?.command ?? DOCKER_ENGINE.command, context: w.engine?.context ?? DOCKER_ENGINE.context };
  if (lock.substitute_engine !== isSubstitute(engine)) throw new Error(lock.substitute_engine ? 'the site lock was made on a substitute engine; it is not for real containers' : 'the site lock is for real containers; the run config names a substitute engine');
  return { bytes, lock, sha256, engine };
}

export function createAdapter(config: Pick<RunConfig, 'adapter' | 'webarena'>, options: AdapterOptions = {}, setup: WebArenaSetup | null = null): TaskAdapter {
  switch (config.adapter) {
    case 'fixture': return new FixtureAdapter(options);
    case 'webarena': {
      const site = setup ?? webarenaSetup(config as RunConfig)!, w = config.webarena!;
      return new WebArenaAdapter({
        ...options, lock: site.lock, lockSha256: site.sha256, pool: poolFor(site.lock.sites, site.engine, isSubstitute(site.engine) ? { interval_ms: 100 } : {}),
        manifest: { bytes: loadPinnedManifest(), path: pinnedManifestPath() }, recorder: w.official === 'recorded' ? { run: recordInChild, channel: w.official_browser ?? null } : null, officialOnly: w.official_only_tasks ?? false
      });
    }
    default: throw new Error(`Unknown adapter ${String(config.adapter)}`);
  }
}

/**
 * shardDir: where the gateway's field record is written (a shard log, sealed with the ledger; review r7 §5 row 2).
 * seals: plan model -> the gateway route seal frozen in the run record (review r8 §4.1); a gateway provider without one
 * is refused, and every send re-reads its configuration against it.
 */
export function providerFactory(config: RunConfig, options: { shardDir?: string; seals?: Record<string, string> } = {}): (cell: PlanCell, attemptId: string) => ModelProvider {
  return (cell, attemptId) => {
    const spec = config.providers[cell.coords.model];
    if (!spec) throw new Error(`No provider configured for model ${cell.coords.model}`);
    switch (spec.kind) {
      case 'scripted': {
        const scenario = spec.scenario ?? 'correct';
        return new ScriptedProvider(new FixturePolicy(armById(cell.coords.arm), cell.coords.task_id, scenario), { cutTurns: scenarioCutTurns(scenario), idPrefix: `scripted-${attemptId}` });
      }
      case 'openai-chat': return new OpenAIChatProvider({ model: spec.model, baseUrl: spec.base_url, apiKeyEnv: spec.api_key_env, thinking: spec.thinking, timeoutMs: spec.timeout_ms });
      case 'openai-responses': return new OpenAIResponsesProvider({ model: spec.model, baseUrl: spec.base_url, apiKeyEnv: spec.api_key_env, cacheTtl: spec.cache_ttl, timeoutMs: spec.timeout_ms });
      case 'gateway': {
        gatewayPreflight(spec);
        if (!options.shardDir) throw new Error('a gateway provider needs the shard directory for its field record');
        const seal = options.seals?.[cell.coords.model];
        if (!seal) throw new Error(`no route seal is frozen in the run record for ${cell.coords.model}; nothing is sent`);
        return new GatewayProvider(loadGatewayConfig(spec, repoRoot), { seal, reload: () => loadGatewayConfig(spec, repoRoot), audit: fieldRecordSink(options.shardDir, { attempt_id: attemptId, cell: cell.key }) });
      }
    }
  };
}

/**
 * The providers as the manifest (and the frozen run record) states them. Review r8 §4.1: a gateway entry carries the
 * route seal (routeSeal: route, scope, report whitelist, thinking, prices, bound, cap, id headers, the authorization's
 * digest), so a later session with another route configuration is refused as drift and every send is checked against it.
 */
export function describeProviders(config: RunConfig, env: NodeJS.ProcessEnv = process.env): Array<{ model: string; provider: string; synthetic: boolean; base_url?: string; options?: Record<string, unknown> }> {
  return Object.entries(config.providers).map(([model, spec]) => spec.kind === 'scripted'
    ? { model, provider: 'scripted', synthetic: true, options: { scenario: spec.scenario ?? 'correct' } }
    : spec.kind === 'gateway' ? (() => { const sealed = routeSeal(loadGatewayConfig(spec, repoRoot, env)); return { model, provider: 'gateway', synthetic: false, options: { provider_model: spec.model, config_ref: spec.config_env ? `env:${spec.config_env}` : 'file', mapping: `${GATEWAY_MAPPING_V1.version}@${mappingSha(GATEWAY_MAPPING_V1).slice(0, 12)}`, route_seal_sha256: sealed.sha256, route: sealed.seal } }; })()
    : { model, provider: spec.kind, synthetic: false, base_url: spec.base_url, options: { provider_model: spec.model, timeout_ms: spec.timeout_ms ?? 180_000, ...(spec.kind === 'openai-chat' ? { thinking: spec.thinking ?? 'provider-default' } : { cache_ttl: spec.cache_ttl ?? 'provider-default' }) } });
}

const ZERO_PACING = { reactionMs: { click: 0, hover: 0, fill: 0, type: 0, select: 0, press: 0, scroll: 0, paste: 0, copy: 0, navigate: 0 }, reactionSpread: 0, readPerLineMs: 0, readCapMs: 0, commitMs: [0, 0] as [number, number], fieldGapMs: 0 };

/** A headless in-process runtime like benchmarks/tokens/bench.ts, with the shared wait policy applied (pacing zero). */
export async function createRuntime(policy: WaitPolicy): Promise<{ runtime: BrowserRuntime; dir: string; headless: boolean }> {
  if (policy.pacing !== 'zero') throw new Error(`wait_policy.pacing ${JSON.stringify(policy.pacing)} is not this protocol (pacing=zero)`);
  const dir = mkdtempSync(join(tmpdir(), 'wm-ablation-'));
  const config = loadConfig('server', { quiet: true });
  config.browser.headless = true;
  config.browser.userDataDir = join(dir, 'profile');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.browser.ambientMouse.enabled = false;
  config.downloads = { directory: join(dir, 'downloads') };
  config.browser.settleMs = policy.settle_ms;
  config.browser.typing = { ...(config.browser.typing ?? {}), tier: policy.typing_tier };
  config.browser.pacing = ZERO_PACING;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));
  return { runtime, dir, headless: config.browser.headless };
}
