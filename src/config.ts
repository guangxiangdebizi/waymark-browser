import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from './core/options.js';
import { normalizeLanguage } from './i18n.js';
import { profileSettings } from './profiles.js';
import { taskSettings } from './core/taskPorts.js';
import { fromRoot } from './core/paths.js';
export { fromRoot };
export { acquireUserDataLock } from './core/userDataLock.js';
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

export function loadConfig(mode: 'server' | 'desktop' = 'server', paths: { defaults?: string; form?: string; local?: string; quiet?: boolean } = {}): AppConfig {
  const path = paths.form ?? env('CONFIG') ?? (mode === 'desktop' ? './config/electron.json' : './config/development.json');
  const defaults = paths.defaults ?? './config/default.json';
  const localPath = paths.local ?? './config/local.json';
  const sources = [defaults, path];
  let merged = mergeConfig(readConfig(defaults), readConfig(path));
  const localFound = existsSync(resolve(localPath));
  if (localFound) { merged = mergeConfig(merged, readConfig(localPath)); sources.push(localPath); }
  const config = { ...merged } as unknown as AppConfig;
  config.mode = mode;
  config.taskSettings = taskSettings(merged, taskSettings(config.taskSettings));
  if (record(merged.tasks)) config.taskSettings = taskSettings(merged.tasks, config.taskSettings);
  if (record(merged.taskSettings)) config.taskSettings = taskSettings(merged.taskSettings, config.taskSettings);
  // Where each layer came from, for startup diagnostics: sources as supplied, local and settingsFile resolved.
  // config.settingsFile may still be replaced after loading (test fixtures), so errors that name it read the live value.
  const fallbackSettings = mode === 'desktop' && config.settingsFile === './data/electron-settings.json' ? './data/settings.json' : undefined;
  const candidateSettings = [fallbackSettings, config.settingsFile].filter((file): file is string => Boolean(file && existsSync(resolve(file))));
  const settingsFound = candidateSettings.length > 0;
  config.configProvenance = { sources, local: resolve(localPath), localFound, settingsFile: resolve(candidateSettings.at(-1) ?? config.settingsFile), settingsFound };
  for (const settingsPath of candidateSettings) {
    sources.push(settingsPath);
    applyLocalSettings(config, readLocalSettings(settingsPath));
  }
  if (env('PORT')) config.server.port = Number(env('PORT'));
  if (env('EXECUTABLE')) config.browser.executablePath = env('EXECUTABLE')!;
  if (env('ENGINE')) config.browser.engine = env('ENGINE') as AppConfig['browser']['engine'];
  if (env('HEADLESS')) config.browser.headless = env('HEADLESS') === '1';
  config.challenge.pythonCommand = resolveChallengePython(config.challenge.pythonCommand);
  if (config.challenge.pythonFallback === 'python' && process.platform !== 'win32') config.challenge.pythonFallback = 'python3';
  config.capabilities.keyboard ??= 'action.keyboard.human';
  config.capabilities.pacing ??= 'action.pacing.human';
  config.capabilities.idle ??= 'idle.adaptive';
  config.capabilities.discriminatorContent ??= 'discriminator.content.heuristic';
  config.capabilities.discriminatorRisk ??= 'discriminator.risk.heuristic';
  config.capabilities.policyBrowser ??= 'policy.browser.declarative';
  config.capabilities.sessionCadence ??= 'session.cadence.adaptive';
  if (config.uploads?.allowedRoots !== undefined) config.uploads.allowedRoots = uploadRoots(config.uploads.allowedRoots);
  config.uiLanguage = config.uiLanguage ? normalizeLanguage(config.uiLanguage) : detectSystemLanguage();
  // A mistake in profiles or proxy stops Waymark here, naming the setting, instead of sending traffic the wrong way.
  profileSettings(config);
  if (!paths.quiet) console.log(`Waymark config (${mode}): ${sources.join(' -> ')}${['PORT', 'EXECUTABLE', 'ENGINE', 'HEADLESS', 'PYTHON'].filter(key => env(key) !== undefined).map(key => ` -> WAYMARK_${key}`).join('')}`);
  if (!paths.quiet && !settingsFound) console.log(`Waymark runtime settings: ${resolve(config.settingsFile)} not found. The files above apply; you can create it (JSON) to change settings. Waymark does not create it at startup.`);
  return config;
}

function applyLocalSettings(config: AppConfig, raw: unknown): void {
  const local = raw as { tasks?: unknown; taskSettings?: unknown; uploads?: unknown; uiLanguage?: string; capabilities?: { clipboard?: string; pointer?: string; keyboard?: string; pacing?: string; idle?: string; challengeOcr?: string; discriminatorContent?: string; discriminatorRisk?: string; policyBrowser?: string; sessionCadence?: string; plugins?: AppConfig['capabilities']['plugins'] }; browser?: { ambientMouse?: { enabled?: boolean; protectedSites?: string[] }; fastInputSites?: string[]; typing?: AppConfig['browser']['typing']; allowPageScripts?: boolean; engine?: AppConfig['browser']['engine']; engineRules?: AppConfig['browser']['engineRules']; identityRules?: AppConfig['browser']['identityRules']; cadence?: AppConfig['browser']['cadence']; hygiene?: unknown }; downloads?: { directory?: unknown; maxBytes?: unknown; timeoutMs?: unknown; scanCommand?: unknown; scanTimeoutMs?: unknown }; auth?: { sites?: unknown; recipes?: unknown }; home?: AppConfig['home']; profiles?: unknown; proxy?: unknown; engine?: unknown };
  if (typeof local.uiLanguage === 'string') config.uiLanguage = local.uiLanguage;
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
  if (typeof local.capabilities?.clipboard === 'string') config.capabilities.clipboard = local.capabilities.clipboard;
  if (typeof local.capabilities?.challengeOcr === 'string') config.capabilities.challengeOcr = local.capabilities.challengeOcr;
  if (typeof local.capabilities?.pointer === 'string') config.capabilities.pointer = local.capabilities.pointer;
  if (typeof local.capabilities?.keyboard === 'string') config.capabilities.keyboard = local.capabilities.keyboard;
  if (typeof local.capabilities?.pacing === 'string') config.capabilities.pacing = local.capabilities.pacing;
  if (typeof local.capabilities?.idle === 'string') config.capabilities.idle = local.capabilities.idle;
  if (typeof local.capabilities?.discriminatorContent === 'string') config.capabilities.discriminatorContent = local.capabilities.discriminatorContent;
  if (typeof local.capabilities?.discriminatorRisk === 'string') config.capabilities.discriminatorRisk = local.capabilities.discriminatorRisk;
  if (typeof local.capabilities?.policyBrowser === 'string') config.capabilities.policyBrowser = local.capabilities.policyBrowser;
  if (typeof local.capabilities?.sessionCadence === 'string') config.capabilities.sessionCadence = local.capabilities.sessionCadence;
  if (Array.isArray(local.capabilities?.plugins)) config.capabilities.plugins = [...(config.capabilities.plugins ?? []), ...local.capabilities.plugins];
  if (typeof local.browser?.ambientMouse?.enabled === 'boolean') config.browser.ambientMouse.enabled = local.browser.ambientMouse.enabled;
  if (Array.isArray(local.browser?.ambientMouse?.protectedSites)) config.browser.ambientMouse.protectedSites = [...(config.browser.ambientMouse.protectedSites ?? []), ...local.browser.ambientMouse.protectedSites];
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
  if (typeof local.browser?.allowPageScripts === 'boolean') config.browser.allowPageScripts = local.browser.allowPageScripts;
  if (local.browser?.engine !== undefined) config.browser.engine = local.browser.engine;
  if (local.browser?.engineRules !== undefined) config.browser.engineRules = local.browser.engineRules;
  if (Array.isArray(local.browser?.identityRules)) config.browser.identityRules = [...(config.browser.identityRules ?? []), ...local.browser.identityRules];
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
  if (record(local.browser?.hygiene)) config.browser.hygiene = { ...config.browser.hygiene, ...(local.browser.hygiene as AppConfig['browser']['hygiene']) };
  if (typeof (local.browser as { openHomeOnStartup?: unknown } | undefined)?.openHomeOnStartup === 'boolean') {
    config.browser.openHomeOnStartup = (local.browser as { openHomeOnStartup: boolean }).openHomeOnStartup;
  }
  if (typeof (local.browser as { navReadinessMs?: unknown } | undefined)?.navReadinessMs === 'number') {
    config.browser.navReadinessMs = (local.browser as { navReadinessMs: number }).navReadinessMs;
  }
  if (typeof (local.browser as { navCommitTimeoutMs?: unknown } | undefined)?.navCommitTimeoutMs === 'number') {
    config.browser.navCommitTimeoutMs = (local.browser as { navCommitTimeoutMs: number }).navCommitTimeoutMs;
  }
  if (record((local as { audit?: unknown }).audit)) {
    config.audit = { ...config.audit, ...((local as { audit: Partial<AppConfig['audit']> }).audit) };
  }
}

function uploadRoots(input: unknown): string[] {
  if (!Array.isArray(input) || !input.every(path => typeof path === 'string' && path.trim() && !path.includes('\0'))) {
    throw new Error('uploads.allowedRoots must be an array of nonempty directory paths.');
  }
  return input;
}

