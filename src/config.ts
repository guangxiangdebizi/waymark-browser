import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from './types.js';
import { normalizeLanguage } from './i18n.js';
import { profileSettings } from './profiles.js';
import { taskSettings } from './tasks/settings.js';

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

export function loadConfig(mode: 'server' | 'desktop' = 'server', paths: { defaults?: string; form?: string; local?: string; quiet?: boolean } = {}): AppConfig {
  const path = paths.form ?? env('CONFIG') ?? (mode === 'desktop' ? './config/electron.json' : './config/development.json');
  const defaults = paths.defaults ?? './config/default.json';
  const localPath = paths.local ?? './config/local.json';
  const sources = [defaults, path];
  let merged = mergeConfig(readConfig(defaults), readConfig(path));
  const localFound = existsSync(resolve(localPath));
  if (localFound) { merged = mergeConfig(merged, readConfig(localPath)); sources.push(localPath); }
  const config = merged as unknown as AppConfig;
  config.mode = mode;
  config.taskSettings = taskSettings(merged, taskSettings(config.taskSettings));
  if (record(merged.tasks)) config.taskSettings = taskSettings(merged.tasks, config.taskSettings);
  // Where each layer came from, for startup diagnostics: sources as supplied, local and settingsFile resolved.
  // config.settingsFile may still be replaced after loading (test fixtures), so errors that name it read the live value.
  const settingsFound = existsSync(resolve(config.settingsFile));
  config.configProvenance = { sources, local: resolve(localPath), localFound, settingsFile: resolve(config.settingsFile), settingsFound };
  if (settingsFound) {
    sources.push(config.settingsFile);
    const local = JSON.parse(readFileSync(resolve(config.settingsFile), 'utf8').replace(/^\uFEFF/, '')) as { tasks?: unknown; uploads?: unknown; uiLanguage?: string; capabilities?: { clipboard?: string; pointer?: string; keyboard?: string; pacing?: string; idle?: string; challengeOcr?: string; plugins?: AppConfig['capabilities']['plugins'] }; browser?: { ambientMouse?: { enabled?: boolean; protectedSites?: string[] }; fastInputSites?: string[]; allowPageScripts?: boolean }; downloads?: { directory?: unknown; maxBytes?: unknown; timeoutMs?: unknown; scanCommand?: unknown; scanTimeoutMs?: unknown }; auth?: { sites?: unknown; recipes?: unknown }; home?: AppConfig['home']; profiles?: unknown; proxy?: unknown };
    if (typeof local.uiLanguage === 'string') config.uiLanguage = local.uiLanguage;
    config.taskSettings = taskSettings(local, config.taskSettings);
    if (record(local.tasks)) config.taskSettings = taskSettings(local.tasks, config.taskSettings);
    if (record(local.uploads) && local.uploads.allowedRoots !== undefined) {
      config.uploads = { ...config.uploads, allowedRoots: uploadRoots(local.uploads.allowedRoots) };
    }
    const selected = local.capabilities?.clipboard;
    // Provider ids are validated once plugins are loaded (createCapabilities); unknown ids fall back to the defaults.
    if (typeof selected === 'string') config.capabilities.clipboard = selected;
    if (typeof local.capabilities?.challengeOcr === 'string') config.capabilities.challengeOcr = local.capabilities.challengeOcr;
    if (typeof local.capabilities?.pointer === 'string') config.capabilities.pointer = local.capabilities.pointer;
    if (typeof local.capabilities?.keyboard === 'string') config.capabilities.keyboard = local.capabilities.keyboard;
    if (typeof local.capabilities?.pacing === 'string') config.capabilities.pacing = local.capabilities.pacing;
    if (typeof local.capabilities?.idle === 'string') config.capabilities.idle = local.capabilities.idle;
    if (Array.isArray(local.capabilities?.plugins)) config.capabilities.plugins = [...(config.capabilities.plugins ?? []), ...local.capabilities.plugins];
    if (typeof local.browser?.ambientMouse?.enabled === 'boolean') config.browser.ambientMouse.enabled = local.browser.ambientMouse.enabled;
    if (Array.isArray(local.browser?.ambientMouse?.protectedSites)) config.browser.ambientMouse.protectedSites = [...(config.browser.ambientMouse.protectedSites ?? []), ...local.browser.ambientMouse.protectedSites];
    if (Array.isArray(local.browser?.fastInputSites)) config.browser.fastInputSites = [...(config.browser.fastInputSites ?? []), ...local.browser.fastInputSites.filter(item => typeof item === 'string')];
    // Download limits and the malware scanner are the owner's to set (docs/downloads.md); only well-formed values count.
    const downloads = local.downloads;
    if (downloads && typeof downloads === 'object') {
      const next = { ...config.downloads };
      if (typeof downloads.directory === 'string' && downloads.directory) next.directory = downloads.directory;
      for (const key of ['maxBytes', 'timeoutMs', 'scanTimeoutMs'] as const) if (typeof downloads[key] === 'number' && Number.isFinite(downloads[key]) && (downloads[key] as number) > 0) next[key] = downloads[key] as number;
      if (Array.isArray(downloads.scanCommand) && downloads.scanCommand.length && downloads.scanCommand.every(part => typeof part === 'string')) next.scanCommand = downloads.scanCommand as string[];
      config.downloads = next;
    }
    if (typeof local.browser?.allowPageScripts === 'boolean') config.browser.allowPageScripts = local.browser.allowPageScripts;
    // Sign-in checks (docs/auth-status.md): sites are added to the defaults; recipes are checked when they are loaded
    // (authRecipes.loadRecipes), and an invalid one is reported by auth_status instead of stopping the app.
    if (local.auth && typeof local.auth === 'object') {
      const auth = { ...config.auth };
      if (Array.isArray(local.auth.sites)) auth.sites = [...(auth.sites ?? []), ...local.auth.sites.filter((item): item is string => typeof item === 'string' && item.trim() !== '')];
      if (Array.isArray(local.auth.recipes)) auth.recipes = [...(auth.recipes ?? []), ...local.auth.recipes];
      config.auth = auth;
    }
    if (Array.isArray(local.home?.quickLinks)) config.home = { ...config.home, quickLinks: local.home.quickLinks };
    // Profiles and proxy routing are the owner's (docs/profiles.md, docs/proxy.md): a profile declared here is added to
    // (or replaces one of the same name in) the config's; proxy settings given here replace the config's key by key.
    if (local.profiles !== undefined) config.profiles = { ...config.profiles, ...(local.profiles as AppConfig['profiles']) };
    if (local.proxy && typeof local.proxy === 'object') config.proxy = { ...config.proxy, ...(local.proxy as AppConfig['proxy']) };
  }
  if (env('PORT')) config.server.port = Number(env('PORT'));
  if (env('EXECUTABLE')) config.browser.executablePath = env('EXECUTABLE')!;
  if (env('HEADLESS')) config.browser.headless = env('HEADLESS') === '1';
  if (env('PYTHON')) config.challenge.pythonCommand = env('PYTHON')!;
  else if (!existsSync(resolve(config.challenge.pythonCommand)) && existsSync(resolve('.venv/bin/python'))) config.challenge.pythonCommand = './.venv/bin/python';
  if (config.challenge.pythonFallback === 'python' && process.platform !== 'win32') config.challenge.pythonFallback = 'python3';
  config.capabilities.keyboard ??= 'action.keyboard.human';
  config.capabilities.pacing ??= 'action.pacing.human';
  config.capabilities.idle ??= 'idle.adaptive';
  if (config.uploads?.allowedRoots !== undefined) config.uploads.allowedRoots = uploadRoots(config.uploads.allowedRoots);
  config.uiLanguage = normalizeLanguage(config.uiLanguage);
  // A mistake in profiles or proxy stops Waymark here, naming the setting, instead of sending traffic the wrong way.
  profileSettings(config);
  if (!paths.quiet) console.log(`Waymark config (${mode}): ${sources.join(' -> ')}${['PORT', 'EXECUTABLE', 'HEADLESS', 'PYTHON'].filter(key => env(key) !== undefined).map(key => ` -> WAYMARK_${key}`).join('')}`);
  if (!paths.quiet && !settingsFound) console.log(`Waymark runtime settings: ${resolve(config.settingsFile)} not found. The files above apply; you can create it (JSON) to change settings. Waymark does not create it at startup.`);
  return config;
}

function uploadRoots(input: unknown): string[] {
  if (!Array.isArray(input) || !input.every(path => typeof path === 'string' && path.trim() && !path.includes('\0'))) {
    throw new Error('uploads.allowedRoots must be an array of nonempty directory paths.');
  }
  return input;
}

export function fromRoot(path: string): string {
  return resolve(process.cwd(), path);
}
