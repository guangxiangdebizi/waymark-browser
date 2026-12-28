/**
 * The shape of a browser engine provider (#99). Engines are one level under the `browser.cdp`
 * channel (#201), which shows them as what it runs on (src/browser/browserChannel.ts). Everything here is pure: finding
 * files, running probes and caching their answers is the browser layer's job (src/browser/engine/EngineProviderRegistry.ts).
 */

/** What an engine can do that Waymark otherwise does itself. Closed: a probe answer outside this list is ignored. */
export const ENGINE_CAPABILITIES = [
  'cdp.stealthProxy', 'cdp.geolocation', 'cdp.deviceMetrics',
  'kernel.fontFilter', 'kernel.webglFamilies', 'kernel.canvasNoise', 'kernel.audioNoise', 'kernel.webrtcPublicIp'
] as const;
export type EngineCapability = typeof ENGINE_CAPABILITIES[number];
export type EngineFamily = 'chromium' | 'gecko';
export type EngineChannel = 'browser.cdp';
export type EngineFreshness = 'current' | 'stale' | 'unknown';

/** The machine a provider looks at; injectable so discovery is tested without the real file system. */
export interface EngineHost {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
}

/** What a probe of one executable found. `flags`: the switch the binary itself named for each capability it has. */
export interface EngineProbe {
  version?: string;
  major?: number;
  capabilities: EngineCapability[];
  flags: Partial<Record<EngineCapability, string>>;
}

export interface EngineProviderDescriptor {
  id: string;
  channel: EngineChannel;
  family: EngineFamily;
  label: string;
  /** Candidate executables, best first. `configured` is the user's own path, tried first where the engine takes one. */
  candidates(host: EngineHost, configured?: string): string[];
  /** How the installed version is read: the version-named folder beside the binary, or `--version`. */
  version: 'flag' | 'folder-on-windows';
  /** Asked once per file identity for capabilities beyond the provider's own (a patched kernel). */
  probeArgs?: string[];
  /** What the engine can do because of how Waymark drives it, without asking the binary. */
  builtin: readonly EngineCapability[];
  /** A user-supplied binary: launch flags come only from what its probe answered. */
  userSupplied?: boolean;
}

/** `Google Chrome 158.0.8127.18`, `Mozilla Firefox 146.0.1`, `Camoufox 135.0.1-beta.24`: the first dotted number. */
export function parseEngineVersion(text: string): { version?: string; major?: number } {
  const match = /(\d+)\.\d+(?:\.\d+){0,2}/.exec(text);
  return match ? { version: match[0], major: Number(match[1]) } : {};
}

const FLAG = /^--[a-z0-9][a-z0-9-]*(?:=[^\s"'`;&|<>]*)?$/i;
const isCapability = (value: unknown): value is EngineCapability => (ENGINE_CAPABILITIES as readonly unknown[]).includes(value);

/**
 * A binary's answer to its capability probe: a JSON object `{"capabilities": {"kernel.fontFilter": "--font-filter"}}`
 * (or a list of names), or lines `kernel.fontFilter=--font-filter` / a bare name. Unknown names and anything that is not
 * a plain `--switch[=value]` are dropped, so a probe can never add an arbitrary argument to a launch.
 */
export function parseCapabilityAnswer(text: string): Pick<EngineProbe, 'capabilities' | 'flags'> {
  const capabilities: EngineCapability[] = [];
  const flags: Partial<Record<EngineCapability, string>> = {};
  const take = (name: unknown, flag?: unknown) => {
    if (!isCapability(name) || capabilities.includes(name)) return;
    if (flag !== undefined && !(typeof flag === 'string' && FLAG.test(flag))) return;
    capabilities.push(name);
    if (typeof flag === 'string') flags[name] = flag;
  };
  const start = text.indexOf('{');
  if (start >= 0) {
    try {
      const listed = (JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)) as { capabilities?: unknown }).capabilities;
      if (Array.isArray(listed)) listed.forEach(name => take(name));
      else if (listed && typeof listed === 'object') for (const [name, flag] of Object.entries(listed)) take(name, flag);
      return { capabilities, flags };
    } catch { /* not JSON: read lines */ }
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim(), at = line.indexOf('=');
    if (line) take(at < 0 ? line : line.slice(0, at).trim(), at < 0 ? undefined : line.slice(at + 1).trim());
  }
  return { capabilities, flags };
}

/** Launch switches for the capabilities the probe returned, from the switch table it gave; nothing for one it lacks. */
export function launchFlags(probe: Pick<EngineProbe, 'capabilities' | 'flags'>): string[] {
  return probe.capabilities.map(name => probe.flags[name]).filter((flag): flag is string => Boolean(flag));
}

/** The kernel capabilities a probe found: the JS persona shims that overlap them are switched off. */
export function kernelOwned(probe: Pick<EngineProbe, 'capabilities'> | undefined): EngineCapability[] {
  return (probe?.capabilities ?? []).filter(name => name.startsWith('kernel.'));
}

/** Two or more Chromium majors behind the local stable Chrome is stale (Chrome ships a major about every four weeks). */
export const STALE_MAJORS = 2;
export function freshnessOf(engineMajor: number | undefined, stableMajor: number | undefined): EngineFreshness {
  if (!engineMajor || !stableMajor) return 'unknown';
  return stableMajor - engineMajor >= STALE_MAJORS ? 'stale' : 'current';
}

/** Where a patched kernel may come from (#99). v1 downloads nothing: the list of allowed remote hosts is empty. */
export interface KernelSource { path?: string; url?: string; sha256?: string }
export const KERNEL_DOWNLOAD_HOSTS: readonly string[] = [];

/** Refuses a kernel without a pinned SHA-256, any non-https or non-allowlisted URL, and any URL at all in v1. */
export function checkKernelSource(source: KernelSource, allowedHosts: readonly string[] = KERNEL_DOWNLOAD_HOSTS): { ok: true } | { ok: false; reason: string } {
  if (!source.sha256 || !/^[0-9a-f]{64}$/i.test(source.sha256.trim())) return { ok: false, reason: 'browser.kernel.sha256 must be the 64-character SHA-256 of the executable; a kernel without a pinned hash is never started.' };
  if (source.url !== undefined) {
    let url: URL;
    try { url = new URL(source.url); } catch { return { ok: false, reason: `browser.kernel.url "${source.url}" is not an address.` }; }
    if (url.protocol !== 'https:') return { ok: false, reason: `browser.kernel.url must be https; ${url.protocol} sources are refused.` };
    if (!allowedHosts.includes(url.hostname)) return { ok: false, reason: `browser.kernel.url host ${url.hostname} is not on Waymark's built-in list of kernel sources${allowedHosts.length ? '' : ' (empty: this version downloads no kernel; set browser.kernel.path to a file you have)'}.` };
  }
  if (!source.path && source.url === undefined) return { ok: false, reason: 'browser.kernel needs path: the executable of the kernel on this machine.' };
  return { ok: true };
}
