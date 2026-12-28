import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fromRoot } from './core/paths.js';
import { effectiveIsolation, isIsolated, isolationProblems, NO_ISOLATION, type EffectiveIsolation, type IsolationOptions } from './core/isolationOptions.js';
import { ENGINE_KINDS, GEO_KEYWORDS, PERSONA_SETTINGS, TYPING_SPEED_TIERS, type AppConfig, type ConcreteEngine, type CookieReuseOptions, type EngineKind, type EngineRule, type GeoSetting, type PersonaSetting, type ProfileOptions, type ProxyOptions, type ProxyRule, type TypingSpeedTier } from './core/options.js';
import { deviceSettings, type DeviceSettings } from './core/deviceOptions.js';
import { directHostProblem, goesDirect, hostMatches, pacDirectLines } from './core/hostPatterns.js';
import { GEO_REGION_CODES } from './core/geoRegions.js';
import { autoEngineStaysInWindow, decideEngineMode, isWaymarkLocalUiUrl } from './core/engineState.js';
export { ENGINE_KINDS, type ConcreteEngine, type CookieReuseOptions, type EngineKind, type EngineRule, type GeoSetting, type PersonaSetting, type ProfileOptions, type ProxyOptions, type ProxyRule };
export { hostMatches };
import { WaymarkError } from './errors.js';

export function replaceProfiles(config: AppConfig, profiles: Record<string, ProfileOptions>) {
  const validated = profileSettings({ ...config, profiles });
  config.profiles = profiles;
  checked.set(config, validated);
}

/** The shared proxy settings, checked like the profiles above before anything changes. */
export function replaceProxy(config: AppConfig, proxy: ProxyOptions) {
  const validated = profileSettings({ ...config, proxy });
  config.proxy = proxy;
  checked.set(config, validated);
}

/**
 * Profiles and proxy routing (issues #23, #24; docs/profiles.md, docs/proxy.md).
 *
 * A profile is a storage of its own: cookies, local storage, cache and the session-cookie copy. Tabs are bound to one
 * profile for their whole life, so two accounts of one site can be signed in side by side. `default` is the profile
 * Waymark always had (browser.userDataDir); it needs no configuration and nothing about it changes.
 *
 * Proxies are chosen per request, in this order: the profile's own `proxy` (every address of that profile goes there),
 * then the first `proxy.rules` entry whose `match` covers the host, then `proxy.default`, then the system proxy (what
 * Waymark always followed). Loopback addresses (Waymark's own pages) never go through a proxy.
 *
 * Nothing here imports Electron or Playwright: the desktop app (desktopMain.ts) and the Chrome driver
 * (BrowserRuntime) turn a ProxyPlan into their own settings.
 */

export const DEFAULT_PROFILE = 'default';
const NAME = /^[a-z0-9_-]{1,32}$/;
/** A Chrome extension id: 32 letters a-p (#120). */
const EXTENSION_ID = /^[a-p]{32}$/;
/** Whether a profile name is one Waymark accepts. */
export const isProfileName = (name: unknown): name is string => typeof name === 'string' && NAME.test(name);
const COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131', '#5c7cfa'];




export type ProxyScheme = 'http' | 'https' | 'socks4' | 'socks5';
export type ProxyServer =
  | { kind: 'direct' }
  | { kind: 'system' }
  | { kind: 'pool'; selector: string }
  | { kind: 'proxy'; scheme: ProxyScheme; host: string; port: number; username?: string; password?: string };

/** How one address is reached: the server, and which setting chose it (the profile, rule N, the default, the system). */
export interface ProxyRoute { server: ProxyServer; via: 'profile' | 'rule' | 'default' | 'system' | 'loopback' | 'directHosts'; rule?: number }

/**
 * What a profile's browser session is set to. system: left alone (the system proxy, as before). direct / fixed: one
 * answer for every address. pac: the rules as a PAC script, whose last answer is `fallback`. With `direct`, those hosts
 * go straight whatever the rest says.
 */
export type ProxyPlan = (
  | { mode: 'system' }
  | { mode: 'direct' }
  | { mode: 'pool'; selector: string }
  | { mode: 'fixed'; server: Extract<ProxyServer, { kind: 'proxy' }> }
  | { mode: 'pac'; script: string; fallback: ProxyServer; rules?: Array<{ match: string[]; server: ProxyServer }> }
) & {
  /** Hosts that go around all of it (core/hostPatterns.ts); left out when there are none. */
  direct?: string[];
};

/** A configuration mistake in profiles or proxy: Waymark refuses to start with it rather than route traffic wrongly. */
export class ProfileConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'ProfileConfigError'; }
}

/** "direct", "system", or scheme://[user:pass@]host[:port]. `where` names the setting in error messages. */
export function parseProxyServer(text: unknown, where: string): ProxyServer {
  if (typeof text !== 'string' || !text.trim()) throw new ProfileConfigError(`${where}: expected "direct", "system" or a proxy address such as "http://127.0.0.1:7890"`);
  const value = text.trim();
  if (value.toLowerCase() === 'direct') return { kind: 'direct' };
  if (value.toLowerCase() === 'system') return { kind: 'system' };
  let url: URL;
  try { url = new URL(value); } catch { throw new ProfileConfigError(`${where}: ${JSON.stringify(redactProxyText(value))} is not a proxy address; write it as scheme://host:port, e.g. "http://127.0.0.1:7890" or "socks5://127.0.0.1:1080"`); }
  const protocol = url.protocol.replace(/:$/, '').toLowerCase();
  const scheme: ProxyScheme | undefined = protocol === 'socks' ? 'socks5' : (['http', 'https', 'socks4', 'socks5'] as const).find(item => item === protocol);
  if (!scheme) throw new ProfileConfigError(`${where}: proxy scheme "${protocol}" is not supported; use http, https, socks4 or socks5`);
  if (!url.hostname) throw new ProfileConfigError(`${where}: the proxy address has no host`);
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) throw new ProfileConfigError(`${where}: a proxy address is scheme://host:port, without a path`);
  const port = url.port ? Number(url.port) : scheme === 'http' ? 80 : scheme === 'https' ? 443 : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProfileConfigError(`${where}: proxy port must be between 1 and 65535`);
  const server: ProxyServer = { kind: 'proxy', scheme, host: url.hostname.toLowerCase(), port };
  if (url.username || url.password) {
    if (scheme === 'socks4') throw new ProfileConfigError(`${where}: SOCKS4 proxies do not support username/password authentication; use socks5, http or https`);
    try {
      server.username = decodeURIComponent(url.username);
      server.password = decodeURIComponent(url.password);
    } catch {
      throw new ProfileConfigError(`${where}: invalid percent-encoding in proxy credentials (${JSON.stringify(redactProxyText(value))})`);
    }
  }
  return server;
}

function serverHasProxyCredentials(server: ProxyServer): boolean {
  return server.kind === 'proxy' && Boolean(server.username || server.password);
}

/**
 * Whether a profile's proxy plan requires the local loopback ProxyBridge (#96). The system proxy with hosts that go around
 * it does: no browser takes both, so Waymark stands in between and asks the system for every connection. A Firefox engine
 * reads a list of hosts by their endings and would send more than it says around the proxy; there the bridge decides.
 */
export function requiresLocalBridge(plan: ProxyPlan, options?: { nonChromium?: boolean }): boolean {
  if (plan.direct && (plan.mode === 'system' || options?.nonChromium)) return true;
  if (plan.mode === 'fixed') return serverHasProxyCredentials(plan.server);
  if (plan.mode === 'pac') {
    if (options?.nonChromium) return true;
    return serverHasProxyCredentials(plan.fallback) || Boolean(plan.rules?.some(rule => serverHasProxyCredentials(rule.server)));
  }
  return false;
}

/** A host pattern of a rule: "*" (every host), "example.com" (only it), "*.example.com" (it and its subdomains), or a glob with * and ?. */
export function checkPattern(pattern: unknown, where: string): string {
  if (typeof pattern !== 'string') throw new ProfileConfigError(`${where}: a match entry is a host pattern such as "*.example.com"`);
  const value = pattern.trim().toLowerCase();
  if (value === '*') return value;
  if (!/^[a-z0-9.*?_-]+$/.test(value) || !/[a-z0-9]/.test(value)) {
    throw new ProfileConfigError(`${where}: ${JSON.stringify(pattern)} is not a host pattern; write a host such as "example.com" or "*.example.com" (no scheme, port or path)`);
  }
  return value;
}

/** A list of hosts that go around the proxy, in lower case and each once. */
function checkDirectHosts(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ProfileConfigError(`${where}: expected a list of hosts such as ["intranet.example.com", "*.corp.example.com", "10.0.0.0/8"]`);
  value.forEach((entry, index) => { const problem = directHostProblem(entry); if (problem) throw new ProfileConfigError(`${where}[${index}]: ${problem}`); });
  return [...new Set((value as string[]).map(entry => entry.trim().toLowerCase()))];
}

/** The hosts that go around the proxy of a profile: its own and those of every profile. */
export function directHostsOf(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string): string[] {
  const settings = profileSettings(config);
  return [...new Set([...settings.directHosts, ...settings.profiles.get(profile)?.directHosts ?? []])];
}

function isLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h);
}

/** Profiles and proxy settings, checked. Built once per configuration (see `profileSettings`). */
export interface ProfileSettings {
  profiles: Map<string, Required<Pick<ProfileOptions, 'label' | 'color'>> & { name: string; userDataDir?: string; proxy?: ProxyServer; engine?: EngineKind; persona: PersonaSetting; geo: GeoSetting; languages?: string[]; device?: DeviceSettings; isolation: EffectiveIsolation; directHosts: string[] }>;
  /** Hosts that go around the proxy in every profile (`proxy.directHosts`). */
  directHosts: string[];
  rules: Array<{ match: string[]; server: ProxyServer }>;
  fallback: ProxyServer;
  defaultEngine?: EngineKind;
  engineRules: Array<{ match: string[]; engine: ConcreteEngine }>;
}

const checked = new WeakMap<object, ProfileSettings>();

/**
 * The configuration's profiles and proxy rules, checked; a mistake throws ProfileConfigError naming the setting.
 * `default` cannot be declared (it is browser.userDataDir; its proxy is proxy.default and proxy.rules).
 */
export function profileSettings(config: Pick<AppConfig, 'profiles' | 'proxy'> & { browser?: Pick<AppConfig['browser'], 'engine' | 'engineRules' | 'persona' | 'geo' | 'languages' | 'isolation'> }): ProfileSettings {
  const known = checked.get(config);
  if (known) return known;
  const profiles: ProfileSettings['profiles'] = new Map();
  const shared = identityOptions(config.browser ?? {}, 'browser', { persona: 'auto', geo: 'auto' });
  const sharedIsolation = checkIsolation(config.browser?.isolation, 'browser.isolation');
  profiles.set(DEFAULT_PROFILE, { name: DEFAULT_PROFILE, label: DEFAULT_PROFILE, color: '', directHosts: [], ...shared, isolation: effectiveIsolation(undefined, sharedIsolation) });
  const declared = config.profiles ?? {};
  if (typeof declared !== 'object' || Array.isArray(declared)) throw new ProfileConfigError('profiles: expected an object of name → options, e.g. {"xhs-a": {}}');
  let index = 0;
  for (const [name, raw] of Object.entries(declared)) {
    const where = `profiles.${name}`;
    if (name === DEFAULT_PROFILE) throw new ProfileConfigError(`${where}: "default" is Waymark's own profile (browser.userDataDir) and cannot be declared; set its proxy with proxy.default and proxy.rules`);
    if (!NAME.test(name)) throw new ProfileConfigError(`${where}: a profile name is 1-32 lowercase letters, digits, "-" or "_"`);
    const options = (raw ?? {}) as ProfileOptions;
    if (typeof options !== 'object' || Array.isArray(options)) throw new ProfileConfigError(`${where}: expected an object such as {"label": "XHS A", "proxy": "http://127.0.0.1:7890"}`);
    if (options.label !== undefined && (typeof options.label !== 'string' || !options.label.trim())) throw new ProfileConfigError(`${where}.label: expected text`);
    if (options.color !== undefined && (typeof options.color !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(options.color))) throw new ProfileConfigError(`${where}.color: expected a colour such as "#1c7ed6"`);
    if (options.userDataDir !== undefined && (typeof options.userDataDir !== 'string' || !options.userDataDir.trim())) throw new ProfileConfigError(`${where}.userDataDir: expected a folder`);
    if (options.engine !== undefined && !ENGINE_KINDS.includes(options.engine)) throw new ProfileConfigError(`${where}.engine: expected one of ${ENGINE_KINDS.join(', ')}`);
    if (options.typing !== undefined) {
      const validTier = typeof options.typing === 'string' && (TYPING_SPEED_TIERS as readonly string[]).includes(options.typing);
      const validObj = typeof options.typing === 'object' && options.typing !== null && !Array.isArray(options.typing) &&
        (options.typing.tier === undefined || (TYPING_SPEED_TIERS as readonly string[]).includes(options.typing.tier as TypingSpeedTier));
      if (!validTier && !validObj) throw new ProfileConfigError(`${where}.typing: expected one of ${TYPING_SPEED_TIERS.join(', ')} or a typing cadence object`);
    }
    if (options.extensions !== undefined && (!Array.isArray(options.extensions) || options.extensions.length > 32 || options.extensions.some(id => typeof id !== 'string' || !EXTENSION_ID.test(id)))) throw new ProfileConfigError(`${where}.extensions: expected a list of extension ids (32 letters a-p), as \`waymark profiles --extensions\` lists them`);
    if (options.device?.form === 'phone' && (options.engine === 'firefox' || options.engine === 'camoufox')) throw new ProfileConfigError(`${where}.device.form: a phone is Chrome for Android, which ${options.engine} cannot present; leave engine out or use chrome or chromium`);
    if (options.rotateEgressOnDegraded === true && options.cookies?.anonymous !== true) throw new ProfileConfigError(`${where}.rotateEgressOnDegraded is only allowed for anonymous profiles (cookies.anonymous: true); Waymark never silently re-routes a logged-in identity`);
    profiles.set(name, {
      name, label: options.label?.trim().slice(0, 24) ?? name, color: options.color ?? COLORS[index++ % COLORS.length],
      ...(options.userDataDir ? { userDataDir: options.userDataDir } : {}),
      ...(options.proxy !== undefined ? { proxy: parseProfileProxy(options.proxy, `${where}.proxy`) } : {}),
      directHosts: checkDirectHosts(options.directHosts, `${where}.directHosts`),
      ...(options.engine ? { engine: options.engine } : {}),
      ...identityOptions(options, where, shared),
      isolation: effectiveIsolation(checkIsolation(options.isolation, `${where}.isolation`), sharedIsolation),
      ...(options.device === undefined ? {} : { device: deviceSettings(options.device, (name === DEFAULT_PROFILE && options.device.form === 'phone') || !anonymous(name, options), (field, message) => new ProfileConfigError(`${where}.device${field && `.${field}`}: ${message}`), name) })
    });
  }
  const defaultEngine = config.browser?.engine;
  if (defaultEngine !== undefined && !ENGINE_KINDS.includes(defaultEngine)) throw new ProfileConfigError(`browser.engine: expected one of ${ENGINE_KINDS.join(', ')}`);
  const engineRules: ProfileSettings['engineRules'] = [];
  if (config.browser?.engineRules !== undefined && !Array.isArray(config.browser.engineRules)) throw new ProfileConfigError('browser.engineRules: expected a list of {"match": [...], "engine": "chrome"}');
  (config.browser?.engineRules ?? []).forEach((rule, i) => {
    const where = `browser.engineRules[${i}]`;
    if (!rule || typeof rule !== 'object') throw new ProfileConfigError(`${where}: expected {"match": ["*.example.com"], "engine": "chrome"}`);
    const list = Array.isArray(rule.match) ? rule.match : [rule.match];
    if (!list.length) throw new ProfileConfigError(`${where}.match: expected at least one host pattern`);
    if (!ENGINE_KINDS.includes(rule.engine as EngineKind) || (rule.engine as string) === 'auto') throw new ProfileConfigError(`${where}.engine: expected electron, chrome, edge, chromium, camoufox or firefox`);
    engineRules.push({ match: list.map((item, j) => checkPattern(item, `${where}.match[${j}]`)), engine: rule.engine });
  });
  const proxy = config.proxy ?? {};
  if (typeof proxy !== 'object' || Array.isArray(proxy)) throw new ProfileConfigError('proxy: expected {"default": ..., "rules": [...]}');
  const rules: ProfileSettings['rules'] = [];
  if (proxy.rules !== undefined && !Array.isArray(proxy.rules)) throw new ProfileConfigError('proxy.rules: expected a list of {"match": [...], "server": ...}');
  (proxy.rules ?? []).forEach((rule, i) => {
    const where = `proxy.rules[${i}]`;
    if (!rule || typeof rule !== 'object') throw new ProfileConfigError(`${where}: expected {"match": ["*.example.com"], "server": "http://127.0.0.1:7890"}`);
    const list = Array.isArray(rule.match) ? rule.match : [rule.match];
    if (!list.length) throw new ProfileConfigError(`${where}.match: expected at least one host pattern`);
    const server = parseProxyServer(rule.server, `${where}.server`);
    if (server.kind === 'system') throw new ProfileConfigError(`${where}.server: a rule sends hosts "direct" or to a proxy; "system" is only for proxy.default`);
    rules.push({ match: list.map((item, j) => checkPattern(item, `${where}.match[${j}]`)), server });
  });
  const fallback = proxy.default === undefined ? { kind: 'system' as const } : parseProxyServer(proxy.default, 'proxy.default');
  const settings = { profiles, rules, fallback, directHosts: checkDirectHosts(proxy.directHosts, 'proxy.directHosts'), ...(defaultEngine ? { defaultEngine } : {}), engineRules };
  checked.set(config, settings);
  return settings;
}

interface IdentitySettings { persona: PersonaSetting; geo: GeoSetting; languages?: string[] }

/** persona, geo and languages of a profile (or of browser, for default), checked; what is left out comes from `fallback` (#15, #79). */
function identityOptions(options: { persona?: unknown; geo?: unknown; languages?: unknown }, where: string, fallback: IdentitySettings): IdentitySettings {
  const persona = options.persona ?? fallback.persona;
  if (typeof persona !== 'string' || !(PERSONA_SETTINGS as readonly string[]).includes(persona)) throw new ProfileConfigError(`${where}.persona: expected one of ${PERSONA_SETTINGS.join(', ')}`);
  const languages = options.languages === undefined ? fallback.languages : checkLanguages(options.languages, `${where}.languages`);
  return { persona: persona as PersonaSetting, geo: options.geo === undefined ? fallback.geo : checkGeo(options.geo, `${where}.geo`), ...(languages ? { languages } : {}) };
}

/** A languages setting: 1 to 10 language tags, most wanted first, in their canonical spelling (`zh-cn` → `zh-CN`). */
export function checkLanguages(value: unknown, where: string): string[] {
  const refuse = () => new ProfileConfigError(`${where}: expected 1 to 10 language tags such as ["zh-CN", "zh", "ja-JP"]`);
  if (!Array.isArray(value) || !value.length || value.length > 10 || value.some(tag => typeof tag !== 'string' || !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(tag.trim()))) throw refuse();
  try { return Intl.getCanonicalLocales(value.map(tag => (tag as string).trim())); } catch { throw refuse(); }
}

/** A geo setting: auto, host, domestic, international, or any ISO 3166-1 alpha-2 country code (core/geoRegions.ts). */
export function checkGeo(value: unknown, where: string): GeoSetting {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((GEO_KEYWORDS as readonly string[]).includes(text.toLowerCase())) return text.toLowerCase();
  if (GEO_REGION_CODES.includes(text.toUpperCase())) return text.toUpperCase();
  throw new ProfileConfigError(`${where}: expected ${GEO_KEYWORDS.join(', ')} or an ISO 3166-1 alpha-2 country code such as US, JP, DE or RU`);
}

/** The persona, geo and languages settings of a profile (#15, #79; docs/profiles.md). */
export function identitySettings(config: Parameters<typeof profileSettings>[0], profile: string): IdentitySettings {
  const entry = profileSettings(config).profiles.get(profile);
  if (!entry) throw new ProfileConfigError(`Unknown profile ${profile}`);
  return { persona: entry.persona, geo: entry.geo, ...(entry.languages ? { languages: entry.languages } : {}) };
}

/** The device a profile's Persona presents and when it changes (#144); undefined when nothing is set. */
function checkIsolation(raw: IsolationOptions | undefined, where: string): IsolationOptions | undefined {
  const problems = isolationProblems(raw, where);
  if (problems.length) throw new ProfileConfigError(problems[0]);
  return raw;
}

/** The isolation a profile's browser starts with (#155): its own setting, else browser.isolation, else none. */
export function isolationOf(config: Parameters<typeof profileSettings>[0], profile: string): EffectiveIsolation {
  return profileSettings(config).profiles.get(profile)?.isolation ?? NO_ISOLATION;
}

/** The profiles that start isolated and with what, for `status` (#155); empty when none does. The desktop app's own Electron tabs are not changed. */
export function isolationReport(config: Parameters<typeof profileSettings>[0]): Record<string, EffectiveIsolation & { engines: string }> {
  const rows: Record<string, EffectiveIsolation & { engines: string }> = {};
  for (const [name, entry] of profileSettings(config).profiles) if (isIsolated(entry.isolation)) rows[name] = { ...entry.isolation, engines: 'chrome, edge, chromium, camoufox, firefox (not the desktop app\'s own Electron tabs)' };
  return rows;
}

export function deviceSettingsOf(config: Parameters<typeof profileSettings>[0], profile: string): DeviceSettings | undefined {
  return profileSettings(config).profiles.get(profile)?.device;
}

function parseProfileProxy(text: unknown, where: string): ProxyServer {
  if (typeof text !== 'string' || !text.startsWith('pool:')) return parseProxyServer(text, where);
  const selector = text.slice(5).trim();
  if (!selector || selector.length > 160 || /[\x00-\x1f\x7f]/.test(selector)) throw new ProfileConfigError(`${where}: expected pool:auto or pool:<node name>`);
  return { kind: 'pool', selector };
}

/** Every profile name, `default` first. */
export function profileNames(config: Pick<AppConfig, 'profiles' | 'proxy'>): string[] { return [...profileSettings(config).profiles.keys()]; }

/** The profile a call asked for (default when left out), or a USAGE error listing the profiles there are. */
export function checkProfile(config: Pick<AppConfig, 'profiles' | 'proxy'>, name: unknown): string {
  if (name === undefined || name === null || name === '') return DEFAULT_PROFILE;
  const names = profileNames(config);
  if (typeof name === 'string' && names.includes(name)) return name;
  throw new WaymarkError('USAGE', `Unknown profile ${JSON.stringify(name)}. Profiles: ${names.join(', ')}. Make one with the profiles tool, action create (docs/profiles.md).`, { profiles: names, example: { profile: names[1] ?? DEFAULT_PROFILE } });
}

/**
 * Where a profile keeps its data. `root` is browser.userDataDir made absolute (the default profile's own folder);
 * `profilesRoot`, when given, is the folder that holds the named profiles' own folders (`<profilesRoot>/<name>`).
 * A running instance asks profileDataDir, which supplies both from the settings.
 */
export function profileDir(config: Pick<AppConfig, 'profiles' | 'proxy'>, name: string, root: string, profilesRoot?: string): string {
  if (name === DEFAULT_PROFILE) return root;
  const profile = profileSettings(config).profiles.get(name);
  if (!profile) throw new ProfileConfigError(`Unknown profile ${name}`);
  const layout = profile.device?.layout;
  if (layout) {
    const base = profile.userDataDir ? resolve(process.cwd(), profile.userDataDir) : join(profilesRoot ?? join(root, 'profiles'), name);
    return join(base, 'layout-' + layout.model.replace(/ /g, '-') + '-' + layout.orientation + '-' + layout.input);
  }
  if (profile.userDataDir) return resolve(process.cwd(), profile.userDataDir);
  if (!profilesRoot) return join(root, 'profiles', name);
  const own = join(profilesRoot, name);
  // Before #62 a profilesRoot was nested once more (`<profilesRoot>/profiles/<name>`); a profile signed in there keeps it.
  const nested = join(profilesRoot, 'profiles', name);
  return !existsSync(own) && existsSync(nested) ? nested : own;
}

/**
 * The one folder a profile's data lives in for this instance (#62): its browser storage, every external engine's
 * `engine-<kind>` folder, persona.json and the profiles listing all use it. Named profiles live in
 * `browser.profilesRoot/<name>` when that is set, else in `browser.userDataDir/profiles/<name>`.
 */
export function profileDataDir(config: Pick<AppConfig, 'profiles' | 'proxy'> & { browser: Pick<AppConfig['browser'], 'userDataDir' | 'profilesRoot'> }, name: string): string {
  const { userDataDir, profilesRoot } = config.browser;
  return profileDir(config, name, fromRoot(userDataDir), profilesRoot ? fromRoot(profilesRoot) : undefined);
}

/** How an address of this profile is reached (for error messages and the profiles listing; the browser decides by itself). */
export function routeFor(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string, address: string): ProxyRoute {
  const settings = profileSettings(config);
  let host = '';
  try { host = new URL(address).hostname.replace(/^\[|\]$/g, ''); } catch { host = address; }
  if (isLoopback(host)) return { server: { kind: 'direct' }, via: 'loopback' };
  if (goesDirect(directHostsOf(config, profile), host)) return { server: { kind: 'direct' }, via: 'directHosts' };
  const own = settings.profiles.get(profile)?.proxy;
  if (own) return { server: own, via: 'profile' };
  const index = settings.rules.findIndex(rule => rule.match.some(pattern => hostMatches(pattern, host)));
  if (index >= 0) return { server: settings.rules[index].server, via: 'rule', rule: index };
  return settings.fallback.kind === 'system' ? { server: settings.fallback, via: 'system' } : { server: settings.fallback, via: 'default' };
}

/**
 * What the profile's browser session is set to. `systemAnswer` is what the system proxy answers (a PAC result such as
 * "PROXY 127.0.0.1:7980" or "DIRECT"), needed only when rules fall back to the system proxy: a PAC script cannot say
 * "use the system proxy", so the answer it gave when Waymark started is written in.
 */
export function proxyPlan(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string, systemAnswer?: string): ProxyPlan {
  const settings = profileSettings(config);
  const own = settings.profiles.get(profile)?.proxy, list = directHostsOf(config, profile), direct = list.length ? { direct: list } : {};
  const single = (server: ProxyServer): ProxyPlan => server.kind === 'direct' ? { mode: 'direct' }
    : { ...(server.kind === 'pool' ? { mode: 'pool' as const, selector: server.selector } : server.kind === 'proxy' ? { mode: 'fixed' as const, server } : { mode: 'system' as const }), ...direct };
  if (own) return single(own);
  if (!settings.rules.length) return single(settings.fallback);
  if (settings.fallback.kind === 'system' && systemAnswer === undefined) {
    throw new ProfileConfigError('proxy.rules fall back to the system proxy, which this browser cannot read; set proxy.default ("direct" or a proxy address)');
  }
  return { mode: 'pac', script: pacScript(settings.rules, settings.fallback.kind === 'system' ? sanitizePac(systemAnswer!) : pacAnswer(settings.fallback), list), fallback: settings.fallback, rules: settings.rules, ...direct };
}

/** Whether a profile's tabs can reach the network through a proxy (then WebRTC is kept off the direct path). */
export function usesProxy(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string): boolean {
  const settings = profileSettings(config);
  const own = settings.profiles.get(profile)?.proxy;
  if (own) return own.kind === 'proxy' || own.kind === 'pool';
  return settings.fallback.kind === 'proxy' || settings.rules.some(rule => rule.server.kind === 'proxy');
}

/** Whether some proxy a profile can reach the network through asks for a user name (then requests need a way to answer it). */
export function needsProxyLogin(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string): boolean {
  const settings = profileSettings(config);
  const own = settings.profiles.get(profile)?.proxy;
  const servers = own ? [own] : [...settings.rules.map(rule => rule.server), settings.fallback];
  return servers.some(server => server.kind === 'proxy' && Boolean(server.username));
}

/** The PAC answer for a server ("DIRECT", "PROXY host:port", "HTTPS host:port", "SOCKS5 host:port", "SOCKS4 host:port"). */
export function pacAnswer(server: ProxyServer): string {
  if (server.kind !== 'proxy') return 'DIRECT';
  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  const keyword = server.scheme === 'http' ? 'PROXY' : server.scheme === 'https' ? 'HTTPS' : server.scheme === 'socks5' ? 'SOCKS5' : 'SOCKS4';
  return `${keyword} ${host}:${server.port}`;
}

/** A system proxy answer is written into the script as data; anything that does not look like a PAC answer becomes DIRECT. */
function sanitizePac(answer: string): string {
  const value = answer.trim();
  return /^((DIRECT|(PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5) [A-Za-z0-9.:[\]_-]+)\s*(;\s*|$))+$/.test(value) ? value : 'DIRECT';
}

/** The rules as a PAC script. Patterns and answers are embedded as JSON strings, so a pattern cannot inject code. */
export function pacScript(rules: ProfileSettings['rules'], fallback: string, direct: readonly string[] = []): string {
  const table = JSON.stringify(rules.map(rule => [rule.match, pacAnswer(rule.server)]));
  return [
    `var RULES = ${table};`,
    `var FALLBACK = ${JSON.stringify(fallback)};`,
    'function wmMatch(p, h) {',
    '  if (p === "*") return true;',
    '  if (p.indexOf("*.") === 0 && p.indexOf("*", 1) < 0 && p.indexOf("?") < 0) { var b = p.substring(2); return h === b || (h.length > b.length && h.substring(h.length - b.length - 1) === "." + b); }',
    '  if (p.indexOf("*") >= 0 || p.indexOf("?") >= 0) return shExpMatch(h, p);',
    '  return h === p;',
    '}',
    'function FindProxyForURL(url, host) {',
    '  var h = host.toLowerCase();',
    '  if (h.charAt(h.length - 1) === ".") h = h.substring(0, h.length - 1);',
    '  if (h === "localhost" || h.indexOf("127.") === 0 || h === "::1" || h === "[::1]" || /\\.localhost$/.test(h)) return "DIRECT";',
    ...pacDirectLines(direct),
    '  for (var i = 0; i < RULES.length; i++) for (var j = 0; j < RULES[i][0].length; j++) if (wmMatch(RULES[i][0][j], h)) return RULES[i][1];',
    '  return FALLBACK;',
    '}'
  ].join('\n');
}

/** A PAC script as the data: URL browsers accept for a PAC address. */
export function pacUrl(script: string): string { return `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(script).toString('base64')}`; }

/** The server as an address without its password: shown in errors, listings and the ledger. */
export function describeServer(server: ProxyServer): string {
  if (server.kind === 'pool') return server.selector === 'auto' ? 'pool:auto' : 'pool:named';
  if (server.kind !== 'proxy') return server.kind;
  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  return `${server.scheme}://${server.username ? `${server.username}:***@` : ''}${host}:${server.port}`;
}

/** A proxy address as typed, with any password masked (for messages about settings that did not parse). */
export function redactProxyText(text: string): string { return text.replace(/(\/\/[^/@:]*):[^/@]*@/, '$1:***@'); }

/** Sign-in details of every configured proxy that has them, by "host:port" (the browser asks for them by host and port). */
export function proxyCredentials(config: Pick<AppConfig, 'profiles' | 'proxy'>): Map<string, { username: string; password: string }> {
  const settings = profileSettings(config);
  const result = new Map<string, { username: string; password: string }>();
  const servers = [...[...settings.profiles.values()].map(profile => profile.proxy), ...settings.rules.map(rule => rule.server), settings.fallback];
  for (const server of servers) {
    if (server?.kind === 'proxy' && server.username) result.set(`${server.host}:${server.port}`, { username: server.username, password: server.password ?? '' });
  }
  return result;
}

/** The route, as reported to agents and in the ledger: never a password. */
export function describeRoute(route: ProxyRoute): { proxy: string; via: string } {
  return { proxy: describeServer(route.server), via: route.via === 'rule' ? `proxy.rules[${route.rule}]` : route.via === 'profile' ? 'profile proxy' : route.via === 'default' ? 'proxy.default' : route.via };
}

/** Network errors that mean the proxy, not the site, failed. */
export const PROXY_ERRORS = /ERR_(PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SOCKS_CONNECTION_FAILED|SOCKS_CONNECTION_HOST_UNREACHABLE|PROXY_AUTH_UNSUPPORTED|PROXY_AUTH_REQUESTED|PROXY_CERTIFICATE_INVALID|MANDATORY_PROXY_CONFIGURATION_FAILED|NO_SUPPORTED_PROXIES|PROXY_HTTP_1_1_REQUIRED|HTTPS_PROXY_TUNNEL_RESPONSE_REDIRECT)/;

type EnginePolicyConfig = Pick<AppConfig, 'profiles' | 'proxy' | 'mode'> & {
  browser?: Partial<Pick<AppConfig['browser'], 'engine' | 'engineRules' | 'userDataDir' | 'profilesRoot'>>;
  server?: Partial<Pick<AppConfig['server'], 'host' | 'port'>>;
};

/**
 * Resolved engine policy for a profile and optional target URL before checking installed host binaries. Where the
 * window cannot show another browser's page (keepAutoEngineInWindow), an automatic choice means the window's own tabs.
 */
export function resolveEnginePolicy(config: EnginePolicyConfig, profile: string, address?: string): EngineKind {
  const policy = configuredEngine(config, profile, address);
  return policy === 'auto' && autoEngineStaysInWindow() ? 'electron' : policy;
}

function configuredEngine(config: EnginePolicyConfig, profile: string, address?: string): EngineKind {
  if (config.mode === 'desktop' && isWaymarkLocalUiUrl(address, config.server)) return 'electron';
  const settings = profileSettings(config);
  const own = settings.profiles.get(profile)?.engine;
  if (own && own !== 'auto') return own;
  if (address && address !== 'about:blank') {
    let host = '';
    try { host = new URL(address).hostname.replace(/^\[|\]$/g, ''); } catch { host = ''; }
    if (host && !isLoopback(host)) {
      const rule = settings.engineRules.find(item => item.match.some(pattern => hostMatches(pattern, host)));
      if (rule) return rule.engine;
    }
  }
  if (own === 'auto') return 'auto';
  const defaultEngine = config.browser?.engine ?? settings.defaultEngine;
  if (defaultEngine) return defaultEngine;
  if (config.mode !== 'desktop') return 'chromium';
  if (config.browser?.userDataDir && settings.profiles.has(profile)) {
    const dir = profileDataDir({ ...config, browser: { userDataDir: config.browser.userDataDir, profilesRoot: config.browser.profilesRoot } }, profile);
    return decideEngineMode(dir, { persist: false }).engine;
  }
  return 'auto';
}

/** Persist the one-shot desktop engine-mode.json decision before the Electron shell writes any files (#90). */
export function prepareProfileEngineMode(
  config: Pick<AppConfig, 'profiles' | 'proxy' | 'mode'> & { browser: Pick<AppConfig['browser'], 'userDataDir' | 'profilesRoot' | 'engine' | 'engineRules'> },
  profile: string
) {
  if (config.mode !== 'desktop') return undefined;
  const settings = profileSettings(config);
  if (!settings.profiles.has(profile)) return undefined;
  const own = settings.profiles.get(profile)?.engine;
  const defaultEngine = config.browser?.engine ?? settings.defaultEngine;
  if ((own && own !== 'auto') || (defaultEngine && defaultEngine !== 'auto')) return undefined;
  return decideEngineMode(profileDataDir(config, profile), { persist: true });
}

/** What `profiles` lists: names, labels, optional engine policy and how they reach the network, never a password. */
export function describeProfiles(config: Pick<AppConfig, 'profiles' | 'proxy'> & { browser?: Pick<AppConfig['browser'], 'engine' | 'engineRules'> }, root: string | ((name: string) => string)): Array<{ name: string; label: string; color?: string; dir: string; proxy: string; engine?: EngineKind }> {
  const dirOf = typeof root === 'string' ? (name: string) => profileDir(config, name, root) : root;
  const settings = profileSettings(config);
  const shared = settings.rules.length ? `proxy.rules (${settings.rules.length}), then ${describeServer(settings.fallback)}` : describeServer(settings.fallback);
  return [...settings.profiles.values()].map(profile => ({
    name: profile.name, label: profile.label, ...(profile.color ? { color: profile.color } : {}),
    dir: dirOf(profile.name),
    proxy: profile.proxy ? describeServer(profile.proxy) : shared,
    ...(profile.engine ? { engine: profile.engine } : settings.defaultEngine ? { engine: settings.defaultEngine } : {})
  }));
}

function anonymous(name: string, options?: ProfileOptions): boolean { return options?.cookies?.anonymous === true || /^anon(?:$|[-_])/i.test(name); }

export function isAnonymousProfile(config: Pick<AppConfig, 'profiles'>, profile: string): boolean {
  return anonymous(profile, config.profiles?.[profile]);
}

/**
 * Whether a profile was told to keep no sign-ins (`cookies.anonymous`). Its name does not count here: somebody may well
 * sign in to a profile called "anon-shop", and a node that anybody can offer is no place for an account (#321).
 */
export function keepsNoSignIns(config: Pick<AppConfig, 'profiles'>, profile: string): boolean {
  return config.profiles?.[profile]?.cookies?.anonymous === true;
}
