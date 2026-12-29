import { execFile } from 'node:child_process';
import { hostMatches } from '../../core/hostPatterns.js';
import { host as computer } from '../../platform.js';

/**
 * What the system proxy says for one address, now. A browser that follows the system proxy asks the system by
 * itself. Waymark asks only where it stands in between: for a profile that follows the system proxy and has hosts that go
 * around it, because no browser can be told both. The answer is a PAC answer ("PROXY 127.0.0.1:7890", "DIRECT") and is
 * never kept for longer than a moment, since proxies are switched on and off while a browser runs. Undefined means that it
 * cannot be told, and then nothing is sent: an address that should have been hidden must not leave straight.
 */
export type SystemProxyAnswer = (url: string) => Promise<string | undefined>;

let source: SystemProxyAnswer | undefined;
/** The desktop app has Chromium's own answer, with automatic configuration and everything else. */
export function useSystemProxy(answer: SystemProxyAnswer | undefined): void { source = answer; }
export const systemProxyFor: SystemProxyAnswer = async url => await (source ?? systemSettings)(url).catch(() => undefined);

/** A system proxy as it is set: a server for each scheme, and the hosts that go around it. `script`: an automatic configuration, which has to be run to know. */
export interface SystemProxySettings { servers: Partial<Record<'http' | 'https' | 'socks' | 'all', string>>; bypass: string[]; script?: boolean }
const NONE: SystemProxySettings = { servers: {}, bypass: [] };

/** `HKCU\...\Internet Settings` as `reg query` prints it. */
export function windowsSettings(printed: string): SystemProxySettings {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, 'mi').exec(printed)?.[1] ?? '';
  if (value('AutoConfigURL')) return { ...NONE, script: true };
  if (Number(value('ProxyEnable')) !== 1 || !value('ProxyServer')) return NONE;
  const servers: SystemProxySettings['servers'] = {};
  for (const part of value('ProxyServer').split(';').map(item => item.trim()).filter(Boolean)) {
    const [, scheme, server] = /^(?:(\w+)=)?(.*)$/.exec(part)!;
    if (!scheme) servers.all = server; else if (scheme === 'http' || scheme === 'https' || scheme === 'socks') servers[scheme] = server;
  }
  return { servers, bypass: value('ProxyOverride').split(/[;,\s]+/).filter(Boolean) };
}

/** `scutil --proxy` on macOS. */
export function macSettings(printed: string): SystemProxySettings {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s*:\\s*(.*?)\\s*$`, 'm').exec(printed)?.[1];
  if (value('ProxyAutoConfigEnable') === '1' || value('ProxyAutoDiscoveryEnable') === '1') return { ...NONE, script: true };
  const servers = Object.fromEntries((['HTTP', 'HTTPS', 'SOCKS'] as const).flatMap(name => value(`${name}Enable`) === '1' && value(`${name}Proxy`) ? [[name.toLowerCase(), `${value(`${name}Proxy`)}:${value(`${name}Port`) ?? ''}`.replace(/:$/, '')]] : []));
  const listed = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(printed)?.[1] ?? '';
  return { servers, bypass: [...listed.matchAll(/^\s*\d+\s*:\s*(\S+)\s*$/gm)].map(([, host]) => host) };
}

/** The variables programs without a desktop go by. */
export function environmentSettings(env: NodeJS.ProcessEnv): SystemProxySettings {
  const value = (name: string) => (env[name.toLowerCase()] ?? env[name])?.trim() || undefined;
  const servers = Object.fromEntries(([['http', 'HTTP_PROXY'], ['https', 'HTTPS_PROXY'], ['all', 'ALL_PROXY']] as const).flatMap(([scheme, name]) => value(name) ? [[scheme, value(name)!]] : []));
  // `.example.com` and `example.com` both mean the domain with everything below it there.
  return { servers, bypass: (value('NO_PROXY') ?? '').split(/[,\s]+/).filter(Boolean).map(entry => entry === '*' || /^[\d.*]+$/.test(entry) ? entry : `*.${entry.replace(/^\*?\./, '')}`) };
}

/** Whether an exception of the system covers a host. `<local>` is every name without a dot; a scheme or port before or behind an entry is left out. */
function excepted(bypass: readonly string[], host: string): boolean {
  return bypass.some(raw => {
    const entry = raw.toLowerCase().replace(/^\w+:\/\//, '').replace(/:\d+$/, '');
    return entry === '<local>' ? !host.includes('.') && !host.includes(':') : !entry.startsWith('<') && hostMatches(entry, host);
  });
}

/** The answer of settings for one address. */
export function answerOf({ servers, bypass, script }: SystemProxySettings, url: string): string | undefined {
  if (script) return undefined;
  const { protocol, hostname } = new URL(url), host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (excepted(bypass, host)) return 'DIRECT';
  const own = servers[protocol === 'https:' || protocol === 'wss:' ? 'https' : 'http'] ?? servers.all;
  const [, scheme, address] = /^(?:(\w+):\/\/)?(?:[^@/]*@)?([^/]+)\/?$/.exec(own ?? servers.socks ?? '') ?? [];
  if (!address) return own || servers.socks ? undefined : 'DIRECT';
  const kind = !own || /^socks5?h?$/i.test(scheme ?? '') ? 'SOCKS5' : scheme?.toLowerCase() === 'https' ? 'HTTPS' : scheme?.toLowerCase() === 'socks4' ? 'SOCKS4' : 'PROXY';
  return `${kind} ${/:\d+$/.test(address) ? address : `${address}:${kind === 'PROXY' ? 80 : kind === 'HTTPS' ? 443 : 1080}`}`;
}

const run = (command: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile(command, args, { windowsHide: true, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
});
const READERS: Partial<Record<NodeJS.Platform, () => Promise<SystemProxySettings>>> = {
  win32: async () => windowsSettings(await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'])),
  darwin: async () => macSettings(await run('scutil', ['--proxy']))
};
/** One page opens dozens of connections at once; they share one look. */
const FRESH_MS = 2000;
let last: { at: number; settings: Promise<SystemProxySettings> } | undefined;

async function systemSettings(url: string): Promise<string | undefined> {
  if (!last || computer.uptimeMs() - last.at > FRESH_MS) last = { at: computer.uptimeMs(), settings: (READERS[process.platform] ?? (async () => environmentSettings(process.env)))() };
  return answerOf(await last.settings, url);
}
