import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fromRoot } from './core/paths.js';
import { ENGINE_KINDS, TYPING_SPEED_TIERS, type AppConfig, type ConcreteEngine, type CookieReuseOptions, type EngineKind, type EngineRule, type ProfileOptions, type ProxyOptions, type ProxyRule, type TypingSpeedTier } from './core/options.js';
export { ENGINE_KINDS, type ConcreteEngine, type CookieReuseOptions, type EngineKind, type EngineRule, type ProfileOptions, type ProxyOptions, type ProxyRule };
import { WaymarkError } from './errors.js';

export function replaceProfiles(config: AppConfig, profiles: Record<string, ProfileOptions>) {
  const validated = profileSettings({ ...config, profiles });
  config.profiles = profiles;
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
 * Nothing here imports Electron or Playwright: the desktop app (electron-main.ts) and the Chrome driver
 * (BrowserRuntime) turn a ProxyPlan into their own settings.
 */

export const DEFAULT_PROFILE = 'default';
const NAME = /^[a-z0-9_-]{1,32}$/;
const COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131', '#5c7cfa'];




export type ProxyScheme = 'http' | 'https' | 'socks4' | 'socks5';
export type ProxyServer =
  | { kind: 'direct' }
  | { kind: 'system' }
  | { kind: 'proxy'; scheme: ProxyScheme; host: string; port: number; username?: string; password?: string };

/** How one address is reached: the server, and which setting chose it (the profile, rule N, the default, the system). */
export interface ProxyRoute { server: ProxyServer; via: 'profile' | 'rule' | 'default' | 'system' | 'loopback'; rule?: number }

/**
 * What a profile's browser session is set to. system: left alone (the system proxy, as before). direct / fixed: one
 * answer for every address. pac: the rules as a PAC script, whose last answer is `fallback`.
 */
export type ProxyPlan =
  | { mode: 'system' }
  | { mode: 'direct' }
  | { mode: 'fixed'; server: Extract<ProxyServer, { kind: 'proxy' }> }
  | { mode: 'pac'; script: string; fallback: ProxyServer };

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
  const server: ProxyServer = { kind: 'proxy', scheme, host: url.hostname.toLowerCase(), port };
  if (url.username) {
    if (scheme === 'socks4' || scheme === 'socks5') throw new ProfileConfigError(`${where}: Chromium cannot sign in to SOCKS proxies; use an http proxy for a proxy that needs a user name`);
    server.username = decodeURIComponent(url.username);
    server.password = decodeURIComponent(url.password);
  }
  return server;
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

/** Whether a host matches a rule pattern; the PAC script (pacScript) makes the same decision in the browser. */
export function hostMatches(pattern: string, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (pattern === '*') return true;
  if (pattern.startsWith('*.') && !pattern.slice(2).includes('*') && !pattern.includes('?')) {
    const base = pattern.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  if (pattern.includes('*') || pattern.includes('?')) return globRegex(pattern).test(h);
  return h === pattern;
}

function globRegex(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

function isLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h);
}

/** Profiles and proxy settings, checked. Built once per configuration (see `profileSettings`). */
export interface ProfileSettings {
  profiles: Map<string, Required<Pick<ProfileOptions, 'label' | 'color'>> & { name: string; userDataDir?: string; proxy?: ProxyServer; engine?: EngineKind }>;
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
export function profileSettings(config: Pick<AppConfig, 'profiles' | 'proxy'> & { browser?: Pick<AppConfig['browser'], 'engine' | 'engineRules'> }): ProfileSettings {
  const known = checked.get(config);
  if (known) return known;
  const profiles: ProfileSettings['profiles'] = new Map();
  profiles.set(DEFAULT_PROFILE, { name: DEFAULT_PROFILE, label: DEFAULT_PROFILE, color: '' });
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
    profiles.set(name, {
      name, label: (options.label ?? name).trim().slice(0, 24), color: options.color ?? COLORS[index++ % COLORS.length],
      ...(options.userDataDir ? { userDataDir: options.userDataDir } : {}),
      ...(options.proxy !== undefined ? { proxy: parseProxyServer(options.proxy, `${where}.proxy`) } : {}),
      ...(options.engine ? { engine: options.engine } : {})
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
    if (!ENGINE_KINDS.includes(rule.engine as EngineKind) || (rule.engine as string) === 'auto') throw new ProfileConfigError(`${where}.engine: expected electron, chrome, edge, chromium or firefox`);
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
  const settings = { profiles, rules, fallback, ...(defaultEngine ? { defaultEngine } : {}), engineRules };
  checked.set(config, settings);
  return settings;
}

/** Every profile name, `default` first. */
export function profileNames(config: Pick<AppConfig, 'profiles' | 'proxy'>): string[] { return [...profileSettings(config).profiles.keys()]; }

/** The profile a call asked for (default when left out), or a USAGE error listing the profiles there are. */
export function checkProfile(config: Pick<AppConfig, 'profiles' | 'proxy'>, name: unknown): string {
  if (name === undefined || name === null || name === '') return DEFAULT_PROFILE;
  const names = profileNames(config);
  if (typeof name === 'string' && names.includes(name)) return name;
  throw new WaymarkError('USAGE', `Unknown profile ${JSON.stringify(name)}. Profiles: ${names.join(', ')}. Profiles are declared in the settings file under "profiles" (docs/profiles.md).`, { profiles: names, example: { profile: names[1] ?? DEFAULT_PROFILE } });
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
  if (profile.userDataDir) return resolve(process.cwd(), profile.userDataDir);
  if (!profilesRoot) return join(root, 'profiles', name);
  const own = join(profilesRoot, name);
  // Before #62 a profilesRoot was nested once more (`<profilesRoot>/profiles/<name>`); a profile signed in there keeps it.
  const nested = join(profilesRoot, 'profiles', name);
  return !existsSync(own) && existsSync(nested) ? nested : own;
}

/**
 * The one folder a profile's data lives in for this instance: its browser storage, every external engine's
 * `engine-<kind>` folder and the profiles listing all use it. Named profiles live in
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
  const own = settings.profiles.get(profile)?.proxy;
  const single = (server: ProxyServer): ProxyPlan => server.kind === 'proxy' ? { mode: 'fixed', server } : { mode: server.kind };
  if (own) return single(own);
  if (!settings.rules.length) return single(settings.fallback);
  if (settings.fallback.kind === 'system' && systemAnswer === undefined) {
    throw new ProfileConfigError('proxy.rules fall back to the system proxy, which this browser cannot read; set proxy.default ("direct" or a proxy address)');
  }
  return { mode: 'pac', script: pacScript(settings.rules, settings.fallback.kind === 'system' ? sanitizePac(systemAnswer!) : pacAnswer(settings.fallback)), fallback: settings.fallback };
}

/** Whether a profile's tabs can reach the network through a proxy (then WebRTC is kept off the direct path). */
export function usesProxy(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string): boolean {
  const settings = profileSettings(config);
  const own = settings.profiles.get(profile)?.proxy;
  if (own) return own.kind === 'proxy';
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
export function pacScript(rules: ProfileSettings['rules'], fallback: string): string {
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
    '  for (var i = 0; i < RULES.length; i++) for (var j = 0; j < RULES[i][0].length; j++) if (wmMatch(RULES[i][0][j], h)) return RULES[i][1];',
    '  return FALLBACK;',
    '}'
  ].join('\n');
}

/** A PAC script as the data: URL browsers accept for a PAC address. */
export function pacUrl(script: string): string { return `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(script).toString('base64')}`; }

/** The server as an address without its password: shown in errors, listings and the ledger. */
export function describeServer(server: ProxyServer): string {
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

/** Resolved engine policy for a profile and optional target URL before checking installed host binaries. */
export function resolveEnginePolicy(config: Pick<AppConfig, 'profiles' | 'proxy' | 'mode'> & { browser?: Pick<AppConfig['browser'], 'engine' | 'engineRules'> }, profile: string, address?: string): EngineKind {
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
  if (settings.defaultEngine) return settings.defaultEngine;
  return config.mode === 'desktop' ? 'electron' : 'chromium';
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

export function isAnonymousProfile(config: Pick<AppConfig, 'profiles'>, profile: string): boolean {
  return config.profiles?.[profile]?.cookies?.anonymous === true || /^anon(?:$|[-_])/i.test(profile);
}
