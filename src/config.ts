import { existsSync, readFileSync } from 'node:fs';
import { checkedZone } from './core/readerClock.js';
import { dirname, join, resolve } from 'node:path';
import type { AppConfig } from './core/options.js';
import { DEFAULT_SAFETY, SAFETY_MODES, type SafetyMode } from './core/safetyTypes.js';
import { ACCESS_MODES, isAccessMode, type AccessOptions } from './core/auth/policy.js';
import { normalizeLanguage } from './i18n.js';
import { profileSettings } from './profiles.js';
import { taskSettings } from './core/taskPorts.js';
import { agentInactiveMinutes, protectedSiteList } from './core/idleSettings.js';
import { notificationSettings } from './core/notifications.js';
import { startExperiment } from './core/experiment.js';
import { settleWrites } from './core/atomicWrite.js';
import { adoptEnvironment } from './core/instanceEnvironment.js';
import { fromRoot } from './core/paths.js';
export { fromRoot };
export { acquireUserDataLock } from './core/userDataLock.js';
import { networkSettings } from './core/networkSettings.js';
import { checkSettings, noteSettingProblems } from './core/settingsCheck.js';
import { moduleHashes } from './core/liveSettings.js';
import { modulesAtOnceProblem } from './core/modulesAtOnce.js';
import { COLLECT_SETTINGS } from './core/collectOptions.js';
import { ASSISTANT_SETTINGS } from './core/keepOptions.js';
import { UPDATE_SETTINGS } from './core/updateOptions.js';
import { SCHEDULE_SETTINGS } from './core/scheduleOptions.js';
import { noteDeclaredProfiles, settingsCandidates } from './core/settingsProvenance.js';
import { secretsOf } from './core/secrets/instance.js';
import { revealSettings } from './core/secrets/settingsSecrets.js';
import { detectSystemLanguage, resolveChallengePython } from './core/pythonResolver.js';

export { detectSystemLanguage, resolveChallengePython };

/** WAYMARK_* is the public prefix; AGENT_BROWSER_* is still honoured for setups created before the rename. */
export function env(name: string): string | undefined {
  return process.env[`WAYMARK_${name}`] ?? process.env[`AGENT_BROWSER_${name}`];
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export function mergeConfig(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    const prior = merged[key];
    merged[key] = record(prior) && record(value) ? mergeConfig(prior, value) : value;
  }
  return merged;
}
const readConfig = (path: string) => JSON.parse(readFileSync(resolve(path), 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;

function readLocalSettings(path: string): unknown {
  try { return readConfig(path); }
  catch { throw new Error(`Cannot read local settings JSON: ${resolve(path)}`); }
}

/** `settings: false` leaves the settings files alone: where everything is, for a restore that replaces them. */
export function loadConfig(mode: 'server' | 'desktop' = 'server', paths: { defaults?: string; form?: string; local?: string; quiet?: boolean; systemLanguage?: string; settings?: boolean } = {}): AppConfig {
  const path = paths.form ?? env('CONFIG') ?? (mode === 'desktop' ? './config/electron.json' : './config/development.json');
  const defaults = paths.defaults ?? './config/default.json';
  const localPath = paths.local ?? './config/local.json';
  const sources = [defaults, path];
  const localFound = existsSync(resolve(localPath));
  if (localFound) sources.push(localPath);
  const layers = sources.map(file => ({ file, raw: readConfig(file) }));
  const merged = layers.reduce((all, { raw }) => mergeConfig(all, raw), {} as Record<string, unknown>);
  adoptEnvironment(merged.environment);
  const config = { ...merged, network: networkSettings(undefined), notifications: undefined } as unknown as AppConfig;
  config.mode = mode;
  const secrets = () => secretsOf(config);
  revealSettings(secrets, config, sources.at(-1)!);
  config.taskSettings = taskSettings(merged, taskSettings(config.taskSettings));
  if (record(merged.tasks)) config.taskSettings = taskSettings(merged.tasks, config.taskSettings);
  if (record(merged.taskSettings)) config.taskSettings = taskSettings(merged.taskSettings, config.taskSettings);
  // Where each layer came from, for startup diagnostics: sources as supplied, local and settingsFile resolved.
  // config.settingsFile may still be replaced after loading (test fixtures), so errors that name it read the live value.
  for (const folder of new Set(settingsCandidates(config).map(file => dirname(resolve(file))))) for (const part of ['.', 'secrets']) settleWrites(join(folder, part));
  const candidateSettings = paths.settings === false ? [] : settingsCandidates(config).filter(file => existsSync(resolve(file)));
  noteDeclaredProfiles(config);
  const settingsFound = candidateSettings.length > 0;
  config.configProvenance = { sources, local: resolve(localPath), localFound, settingsFile: resolve(candidateSettings.at(-1) ?? config.settingsFile), settingsFound };
  for (const { file, raw } of layers) noteSettingProblems(config, file, checkSettings(file, raw, 'config'));
  for (const settingsPath of candidateSettings) {
    sources.push(settingsPath);
    const raw = revealSettings(secrets, readLocalSettings(settingsPath), settingsPath);
    noteSettingProblems(config, resolve(settingsPath), checkSettings(resolve(settingsPath), raw, 'settings'));
    applyLocalSettings(config, raw);
  }
  const problems = config.configProvenance.problems ?? [];
  if (problems.length && ['1', 'true'].includes(env('STRICT_CONFIG') ?? '')) throw new Error(`WAYMARK_STRICT_CONFIG is set and the configuration has settings without effect:\n${problems.map(item => `- ${item.message}`).join('\n')}`);
  if (env('PORT')) config.server.port = Number(env('PORT'));
  if (env('EXECUTABLE')) config.browser.executablePath = env('EXECUTABLE')!;
  if (env('ENGINE')) config.browser.engine = env('ENGINE') as AppConfig['browser']['engine'];
  if (env('HEADLESS')) config.browser.headless = env('HEADLESS') === '1';
  config.access = accessSettings(config.access, env('ACCESS_MODE'));
  config.challenge.pythonCommand = resolveChallengePython(config.challenge.pythonCommand);
  if (config.challenge.pythonFallback === 'python' && process.platform !== 'win32') config.challenge.pythonFallback = 'python3';
  config.capabilities.keyboard ??= 'action.keyboard.human';
  config.capabilities.pacing ??= 'action.pacing.human';
  config.capabilities.idle ??= 'idle.adaptive';
  config.capabilities.discriminatorContent ??= 'discriminator.content.heuristic';
  config.capabilities.discriminatorRisk ??= 'discriminator.risk.heuristic';
  config.capabilities.policyBrowser ??= 'policy.browser.declarative';
  config.capabilities.policySafety ??= 'policy.safety.structured';
  config.capabilities.sessionCadence ??= 'session.cadence.adaptive';
  config.capabilities.notifier ??= 'notifier.webhook';
  config.capabilities.policyInput ??= 'policy.input.structural';
  config.capabilities.syncStorage ??= 'sync.storage.folder';
  config.safety = normalizeSafety(config.safety, env('SAFETY_MODE'));
  if (config.uploads?.allowedRoots !== undefined) config.uploads.allowedRoots = uploadRoots(config.uploads.allowedRoots);
  config.uiLanguage = config.uiLanguage ? normalizeLanguage(config.uiLanguage) : detectSystemLanguage(process.env, paths.systemLanguage);
  if (config.uiTimezone !== undefined) config.uiTimezone = checkedZone(config.uiTimezone);
  startExperiment(config);
  // A mistake in profiles or proxy stops Waymark here, naming the setting, instead of sending traffic the wrong way.
  profileSettings(config);
  if (!paths.quiet) console.log(`Waymark config (${mode}): ${sources.join(' -> ')}${['PORT', 'EXECUTABLE', 'ENGINE', 'HEADLESS', 'PYTHON'].filter(key => env(key) !== undefined).map(key => ` -> WAYMARK_${key}`).join('')}`);
  if (!paths.quiet) for (const { message } of problems) console.warn(`Waymark config warning: ${message}`);
  if (!paths.quiet && !settingsFound) console.log(`Waymark runtime settings: ${resolve(config.settingsFile)} not found. The files above apply; you can create it (JSON) to change settings. Waymark does not create it at startup.`);
  return config;
}

function applyGroups(config: AppConfig, { schedules, collecting, assistant, updates }: { schedules?: unknown; collecting?: unknown; assistant?: unknown; updates?: unknown }): void {
  if (schedules !== undefined) config.schedules = { ...config.schedules, ...SCHEDULE_SETTINGS.options(schedules) };
  if (collecting !== undefined) config.collecting = { ...config.collecting, ...COLLECT_SETTINGS.options(collecting) };
  if (assistant !== undefined) config.assistant = { ...config.assistant, ...ASSISTANT_SETTINGS.options(assistant) };
  if (updates !== undefined) config.updates = { ...config.updates, ...UPDATE_SETTINGS.options(updates) };
}

function applyNetlog(config: AppConfig, raw: unknown): void { if (record(raw)) config.netlog = { ...config.netlog, ...raw }; }

function applyEcosystem(config: AppConfig, raw: unknown): void {
  if (!record(raw)) return;
  const { pluginsDir, trustedModules, plazaFolders, modulesAtOnce } = raw;
  config.ecosystem = {
    ...config.ecosystem,
    ...(typeof pluginsDir === 'string' && pluginsDir ? { pluginsDir } : {}),
    ...(Array.isArray(trustedModules) ? { trustedModules: moduleHashes(trustedModules) } : {}),
    ...(modulesAtOnce !== undefined && !modulesAtOnceProblem(modulesAtOnce) ? { modulesAtOnce: modulesAtOnce as number } : {}),
    ...(Array.isArray(plazaFolders) ? { plazaFolders: plazaFolders.filter((folder): folder is string => typeof folder === 'string' && folder.trim() !== '') } : {})
  };
}

function applyNotifications(config: AppConfig, local: object): void {
  const { capabilities, notifications } = local as { capabilities?: { notifier?: unknown }; notifications?: unknown };
  if (typeof capabilities?.notifier === 'string') config.capabilities.notifier = capabilities.notifier;
  if (notifications !== undefined) config.notifications = notificationSettings(notifications, message => console.warn(`Waymark config warning: ${message}`));
}

/** Exported for the test that compares what it reads with RUNTIME_SETTINGS. */
export function applyLocalSettings(config: AppConfig, raw: unknown): void {
  const local = raw as { tasks?: unknown; taskSettings?: unknown; uploads?: unknown; uiLanguage?: string; capabilities?: Partial<AppConfig['capabilities']>; browser?: { newProfileMode?: AppConfig['browser']['newProfileMode']; ambientMouse?: { enabled?: boolean; protectedSites?: string[] }; fastInputSites?: string[]; typing?: AppConfig['browser']['typing']; allowPageScripts?: boolean; persistSessionCookies?: boolean; openHomeOnStartup?: boolean; engine?: AppConfig['browser']['engine']; engineRules?: AppConfig['browser']['engineRules']; persona?: AppConfig['browser']['persona']; geo?: AppConfig['browser']['geo']; languages?: AppConfig['browser']['languages']; identityRules?: AppConfig['browser']['identityRules']; inputRules?: AppConfig['browser']['inputRules']; cadence?: AppConfig['browser']['cadence']; hygiene?: unknown }; downloads?: { directory?: unknown; maxBytes?: unknown; timeoutMs?: unknown; scanCommand?: unknown; scanTimeoutMs?: unknown }; auth?: { sites?: unknown; recipes?: unknown }; home?: AppConfig['home']; extensions?: unknown; profiles?: unknown; proxy?: unknown; network?: unknown; engine?: unknown };
  if (local.network !== undefined) config.network = networkSettings(local.network);
  if (record((local as { access?: unknown }).access)) config.access = accessSettings({ ...config.access, ...(local as { access: AccessOptions }).access }, env('ACCESS_MODE'));
  if (typeof local.uiLanguage === 'string') config.uiLanguage = local.uiLanguage;
  if ('uiTimezone' in local) config.uiTimezone = checkedZone(local.uiTimezone);
  config.taskSettings = taskSettings(local, config.taskSettings);
  if (record(local.tasks)) config.taskSettings = taskSettings(local.tasks, config.taskSettings);
  if (record(local.taskSettings)) config.taskSettings = taskSettings(local.taskSettings, config.taskSettings);
  if (record(local.uploads)) {
    const { maxBytes, allowedRoots } = local.uploads;
    const next = { ...config.uploads };
    if (typeof maxBytes === 'number' && Number.isSafeInteger(maxBytes) && maxBytes > 0) next.maxBytes = maxBytes;
    if (allowedRoots !== undefined) next.allowedRoots = uploadRoots(allowedRoots);
    config.uploads = next;
  }
  for (const slot of ['clipboard', 'challengeOcr', 'pointer', 'scroll', 'keyboard', 'pacing', 'idle',
    'discriminatorContent', 'discriminatorRisk', 'policyBrowser', 'policySafety', 'sessionCadence', 'policyInput', 'syncStorage'] as const) {
    const provider = local.capabilities?.[slot];
    if (typeof provider === 'string') config.capabilities[slot] = provider;
  }
  if (record((local as { safety?: unknown }).safety)) config.safety = normalizeSafety({ ...config.safety, ...((local as { safety: Partial<AppConfig['safety']> }).safety) });
  applyEcosystem(config, (local as { ecosystem?: unknown }).ecosystem); applyNotifications(config, local); applyNetlog(config, (local as { netlog?: unknown }).netlog);
  applyGroups(config, local as { schedules?: unknown; collecting?: unknown; assistant?: unknown });
  if (Array.isArray(local.capabilities?.plugins)) config.capabilities.plugins = [...(config.capabilities.plugins ?? []), ...local.capabilities.plugins];
  if (typeof local.browser?.ambientMouse?.enabled === 'boolean') config.browser.ambientMouse.enabled = local.browser.ambientMouse.enabled;
  // Kept apart from the config file's list, so the console edits only what the owner added there.
  if (local.browser?.ambientMouse?.protectedSites !== undefined) config.browser.ambientMouse.ownerProtectedSites = protectedSiteList(local.browser.ambientMouse.protectedSites);
  const inactive = agentInactiveMinutes((local.browser?.ambientMouse as { agentInactiveMinutes?: unknown } | undefined)?.agentInactiveMinutes);
  if (inactive !== undefined) config.browser.ambientMouse.agentInactiveMinutes = inactive;
  if (Array.isArray(local.browser?.fastInputSites)) config.browser.fastInputSites = [...(config.browser.fastInputSites ?? []), ...local.browser.fastInputSites.filter(item => typeof item === 'string')];
  if (record(local.browser?.typing)) {
    const incoming = local.browser.typing as NonNullable<AppConfig['browser']['typing']>;
    const siteRules = Array.isArray(incoming.siteRules) ? [...(config.browser.typing?.siteRules ?? []), ...incoming.siteRules] : config.browser.typing?.siteRules;
    config.browser.typing = { ...config.browser.typing, ...incoming, ...(siteRules ? { siteRules } : {}) };
  }
  const downloads = local.downloads;
  if (downloads && typeof downloads === 'object') {
    const next = { ...config.downloads };
    if (typeof downloads.directory === 'string' && downloads.directory) next.directory = downloads.directory;
    for (const key of ['maxBytes', 'timeoutMs', 'scanTimeoutMs'] as const) if (typeof downloads[key] === 'number' && Number.isFinite(downloads[key]) && (downloads[key] as number) > 0) next[key] = downloads[key] as number;
    if (Array.isArray(downloads.scanCommand) && downloads.scanCommand.length && downloads.scanCommand.every(part => typeof part === 'string')) next.scanCommand = downloads.scanCommand as string[];
    config.downloads = next;
  }
  for (const key of ['allowPageScripts', 'persistSessionCookies', 'openHomeOnStartup'] as const) if (typeof local.browser?.[key] === 'boolean') config.browser[key] = local.browser[key];
  if (local.browser?.engine !== undefined) config.browser.engine = local.browser.engine;
  if (local.browser?.newProfileMode !== undefined) config.browser.newProfileMode = local.browser.newProfileMode;
  if (local.browser?.engineRules !== undefined) config.browser.engineRules = local.browser.engineRules;
  if (local.browser?.persona !== undefined) config.browser.persona = local.browser.persona;
  if (local.browser?.geo !== undefined) config.browser.geo = local.browser.geo;
  if (local.browser?.languages !== undefined) config.browser.languages = local.browser.languages;
  for (const list of ['inputRules', 'identityRules'] as const) if (Array.isArray(local.browser?.[list])) Object.assign(config.browser, { [list]: [...(config.browser[list] ?? []), ...local.browser[list]] });
  if (record(local.browser?.cadence)) config.browser.cadence = { ...config.browser.cadence, ...local.browser.cadence };
  if (local.auth && typeof local.auth === 'object') {
    const auth = { ...config.auth };
    if (Array.isArray(local.auth.sites)) auth.sites = [...(auth.sites ?? []), ...local.auth.sites.filter((item): item is string => typeof item === 'string' && item.trim() !== '')];
    if (Array.isArray(local.auth.recipes)) auth.recipes = [...(auth.recipes ?? []), ...local.auth.recipes];
    config.auth = auth;
  }
  if (Array.isArray(local.home?.quickLinks)) config.home = { ...config.home, quickLinks: local.home.quickLinks };
  if (local.profiles !== undefined) config.profiles = { ...config.profiles, ...(local.profiles as AppConfig['profiles']) };
  if (local.proxy && typeof local.proxy === 'object') config.proxy = { ...config.proxy, ...(local.proxy as AppConfig['proxy']) };
  if (record(local.engine)) config.engine = { ...config.engine, ...(local.engine as AppConfig['engine']) };
  if (record(local.extensions)) config.extensions = { agentInstall: (local.extensions as { agentInstall?: unknown }).agentInstall === true };
  if (record(local.browser?.hygiene)) config.browser.hygiene = { ...config.browser.hygiene, ...(local.browser.hygiene as AppConfig['browser']['hygiene']) };
  for (const key of ['navReadinessMs', 'navCommitTimeoutMs', 'gpuWatchMs'] as const) {
    const value = (local.browser as Record<string, unknown> | undefined)?.[key];
    if (typeof value === 'number') config.browser[key] = value;
  }
  if (record((local as { audit?: unknown }).audit)) {
    config.audit = { ...config.audit, ...((local as { audit: Partial<AppConfig['audit']> }).audit) };
  }
}

/** A misspelt mode must not quietly leave the control plane open, so it stops the start (#112). */
function accessSettings(raw: AccessOptions | undefined, envMode?: string): AccessOptions {
  const mode: unknown = envMode ?? raw?.mode;
  if (mode !== undefined && !isAccessMode(mode)) throw new Error(`access.mode: expected ${ACCESS_MODES.join(' or ')}`);
  return mode === undefined ? {} : { mode };
}

function normalizeSafety(raw?: AppConfig['safety'], envMode?: string): Required<NonNullable<AppConfig['safety']>> {
  const modeCandidate = envMode ?? raw?.mode;
  const mode: SafetyMode = typeof modeCandidate === 'string' && (SAFETY_MODES as readonly string[]).includes(modeCandidate) ? modeCandidate as SafetyMode : DEFAULT_SAFETY.mode;
  const num = (v: unknown, fallback: number, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
  const allowlistOrigins = Array.isArray(raw?.allowlistOrigins) ? raw.allowlistOrigins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0) : [];
  return {
    mode,
    confirmTimeoutMs: num(raw?.confirmTimeoutMs, DEFAULT_SAFETY.confirmTimeoutMs, 2000, 300_000),
    allowlistOrigins,
    loopWarnAt: num(raw?.loopWarnAt, DEFAULT_SAFETY.loopWarnAt, 2, 50),
    loopHaltAt: num(raw?.loopHaltAt, DEFAULT_SAFETY.loopHaltAt, 3, 100),
    loopWindow: num(raw?.loopWindow, DEFAULT_SAFETY.loopWindow, 4, 40),
    maxOscillations: num(raw?.maxOscillations, DEFAULT_SAFETY.maxOscillations, 2, 20)
  };
}

function uploadRoots(input: unknown): string[] {
  if (!Array.isArray(input) || !input.every(path => typeof path === 'string' && path.trim() && !path.includes('\0'))) {
    throw new Error('uploads.allowedRoots must be an array of nonempty directory paths.');
  }
  return input;
}

