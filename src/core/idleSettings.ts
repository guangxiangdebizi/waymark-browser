/** What the owner decides about idle behaviour beyond on/off: sites it never clicks on, and how long it outlives an agent. */
export interface IdleGating {
  /** Hosts, URL fragments or /regular expressions/ that get no idle clicks or visits. */
  ownerProtectedSites?: string[];
  /** Idle input stops on a tab once no agent has used it for this long. */
  agentInactiveMinutes?: number;
}

export const DEFAULT_AGENT_INACTIVE_MINUTES = 5;
export const AGENT_INACTIVE_RANGE = { min: 1, max: 1440 } as const;
const MAX_SITES = 200;
const MAX_PATTERN = 300;

const isRegex = (pattern: string) => pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/');

function patternProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== 'string') return 'must be text';
  const text = pattern.trim();
  // One or two characters match nearly every address, so they are a typing slip, not a site.
  if (text.length < 3) return 'needs at least 3 characters';
  if (text.length > MAX_PATTERN) return `is longer than ${MAX_PATTERN} characters`;
  if (isRegex(text)) try { new RegExp(text.slice(1, -1), 'i'); } catch { return 'is not a valid regular expression'; }
  return undefined;
}

/** A clean list: trimmed, without blanks or repeats. Strict (the settings API) refuses what a settings file only drops. */
export function protectedSiteList(value: unknown, strict = false): string[] {
  if (!Array.isArray(value)) {
    if (strict) throw new Error('protectedSites must be a list of hosts, URL fragments or /regular expressions/');
    return [];
  }
  const sites = new Set<string>();
  for (const item of value) {
    if (typeof item === 'string' && !item.trim()) continue;
    const problem = patternProblem(item);
    if (!problem) sites.add((item as string).trim());
    else if (strict) throw new Error(`protectedSites: ${JSON.stringify(item)} ${problem}`);
  }
  if (sites.size > MAX_SITES && strict) throw new Error(`protectedSites holds at most ${MAX_SITES} entries`);
  return [...sites].slice(0, MAX_SITES);
}

export function agentInactiveMinutes(value: unknown, strict = false): number | undefined {
  const { min, max } = AGENT_INACTIVE_RANGE;
  if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) return value;
  if (strict) throw new Error(`agentInactiveMinutes must be a number from ${min} to ${max}`);
  return undefined;
}

/** Whether an address is on either list: the config file's, or the one the owner keeps in the console. */
export function isProtectedSite(url: string, options: { protectedSites?: string[]; ownerProtectedSites?: string[] }): boolean {
  const address = url.toLowerCase();
  return [...options.protectedSites ?? [], ...options.ownerProtectedSites ?? []]
    .some(pattern => isRegex(pattern) ? new RegExp(pattern.slice(1, -1), 'i').test(url) : address.includes(pattern.toLowerCase()));
}
