/**
 * Context options for runs whose network and workers belong to the caller (#155), such as an evaluation harness: off by
 * default, set per profile or for every profile (`browser.isolation`, also what an in-process embedding passes).
 *
 * - `serviceWorkers: "block"`: no page gets a Service Worker, and requests skip any worker registered before, so every
 *   request reaches request interception (Playwright documents that routes cannot see worker answers).
 * - `extraArgs`: launch switches from the allow-list below, nothing else. The list is data: a switch is added here with
 *   the reason it is safe, and, where Gecko has the same behaviour as a preference, that preference.
 */

export interface IsolationOptions {
  serviceWorkers?: 'allow' | 'block';
  extraArgs?: string[];
}

export interface EffectiveIsolation {
  serviceWorkers: 'allow' | 'block';
  extraArgs: string[];
}

export interface AllowedLaunchArg {
  flag: string;
  values: readonly string[];
  reason: string;
  /** The Firefox preferences that do the same on Camoufox and Firefox. */
  gecko?: Readonly<Record<string, boolean | number | string>>;
}

export const ALLOWED_EXTRA_ARGS: readonly AllowedLaunchArg[] = [
  {
    // Chromium sends localhost and 127.0.0.1 around any proxy by default; `<-loopback>` takes them off that implicit list.
    flag: '--proxy-bypass-list', values: ['<-loopback>'],
    reason: 'loopback requests go through the configured proxy instead of around it',
    gecko: { 'network.proxy.allow_hijacking_localhost': true }
  }
];

export const NO_ISOLATION: EffectiveIsolation = { serviceWorkers: 'allow', extraArgs: [] };

function allowed(arg: string): AllowedLaunchArg | undefined {
  const at = arg.indexOf('=');
  const flag = at < 0 ? arg : arg.slice(0, at), value = at < 0 ? '' : arg.slice(at + 1);
  return ALLOWED_EXTRA_ARGS.find(entry => entry.flag === flag && entry.values.includes(value));
}

/** What is wrong with an isolation setting, as messages naming the key; empty when it is fine. */
export function isolationProblems(raw: unknown, where: string): string[] {
  if (raw === undefined) return [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [`${where}: expected {"serviceWorkers": "block", "extraArgs": ["--proxy-bypass-list=<-loopback>"]}`];
  const value = raw as IsolationOptions;
  const problems: string[] = [];
  if (value.serviceWorkers !== undefined && value.serviceWorkers !== 'allow' && value.serviceWorkers !== 'block') problems.push(`${where}.serviceWorkers: expected "allow" or "block"`);
  if (value.extraArgs !== undefined && !Array.isArray(value.extraArgs)) problems.push(`${where}.extraArgs: expected a list of switches`);
  for (const [i, arg] of (Array.isArray(value.extraArgs) ? value.extraArgs : []).entries()) {
    if (typeof arg !== 'string' || !allowed(arg)) {
      problems.push(`${where}.extraArgs[${i}]: ${JSON.stringify(arg)} is not on the allow-list; allowed: ${ALLOWED_EXTRA_ARGS.flatMap(entry => entry.values.map(v => `${entry.flag}=${v}`)).join(', ')}`);
    }
  }
  return problems;
}

/** A profile's own setting wins as a whole over the shared one; with neither, nothing changes. */
export function effectiveIsolation(own: IsolationOptions | undefined, shared: IsolationOptions | undefined): EffectiveIsolation {
  const chosen = own ?? shared;
  if (!chosen) return NO_ISOLATION;
  return { serviceWorkers: chosen.serviceWorkers ?? 'allow', extraArgs: [...new Set(chosen.extraArgs ?? [])] };
}

export const isIsolated = (value: EffectiveIsolation) => value.serviceWorkers === 'block' || value.extraArgs.length > 0;

/** The Firefox preferences for the allowed switches, for Gecko engines, which take no Chromium switches. */
export function geckoPrefsFor(extraArgs: readonly string[]): Record<string, boolean | number | string> {
  return Object.assign({}, ...extraArgs.map(arg => allowed(arg)?.gecko ?? {}));
}
