/**
 * Which tools a connection lists (#104). Every tool schema is read by the model on every turn, so a coding agent that
 * only browses should not carry the management tools. A tool belongs to one tier; a profile is a set of tiers.
 *
 * This is about what a client loads, not about what it may do: access tokens decide that (src/core/auth/toolPolicy.ts),
 * and `discover` finds and calls what a small profile leaves out (#184).
 * tests/mcp_tool_profiles.test.ts fails while a registered tool has no tier.
 */
export const TOOL_PROFILES = ['core', 'extended', 'full'] as const;
export type ToolProfile = typeof TOOL_PROFILES[number];
/** What a connection that names no profile gets: every tool it had before there were profiles. */
export const DEFAULT_TOOL_PROFILE: ToolProfile = 'full';

/**
 * `core`: read and operate pages. `extended`: sign-ins, scripts and the rest of an agent's work. `admin`: settings and
 * records of Waymark itself. `legacy`: names that only the full list has, because clients of it may use them.
 */
type Tier = 'core' | 'extended' | 'admin' | 'legacy';
export const TOOL_TIERS: Readonly<Record<string, Tier>> = {
  tabs: 'core', navigate: 'core', snapshot: 'core', read: 'core', act: 'core', batch: 'core', wait: 'core', screenshot: 'core',
  upload: 'core', download: 'core', grep: 'core', request_human_help: 'core', await_human_help: 'core', discover: 'core',
  auth_status: 'extended', cookies: 'extended', challenge: 'extended', evaluate: 'extended', pdf: 'extended', windows: 'extended',
  tab_groups: 'extended', scripts: 'extended', skills: 'extended', whoami: 'extended', name_session: 'extended',
  // Deprecated: snapshot {"since": "last"} does the same.
  diff: 'extended',
  profiles: 'admin', capabilities: 'admin', plugins: 'admin', audit: 'admin', history: 'admin', stats: 'admin', traces: 'admin',
  ui_config: 'admin', report_usage: 'admin', network: 'admin', schedules: 'admin', automations: 'admin', instance: 'admin',
  // One tool with an action, `skills`, does what these three do.
  save_skill: 'legacy', list_skills: 'legacy', mark_skill_run: 'legacy'
};

const PROFILE_TIERS: Readonly<Record<ToolProfile, readonly Tier[]>> = {
  core: ['core'],
  extended: ['core', 'extended'],
  full: ['core', 'extended', 'admin', 'legacy']
};
/** The full list stays word for word what it was: it has the old names of `skills`, and leaves nothing out to discover. */
const NOT_IN_FULL = new Set(['skills', 'discover']);

/**
 * How many characters the answer to tools/list has, about: every client pays for it on every turn, so growth is noticed
 * here and not in somebody's bill. It is no ceiling. What an AI needs to know is not cut to fit a number: put it in a tier
 * that fewer clients load, where discover still finds it, or raise the number and write down what for.
 * full: 57,500 since 0.40 for the rules, roads and leases of `network` (#387 to #389); 61,000 since 0.42 for `automations`,
 * which says how a script is written so that the first one an agent writes is one that runs (#420), for the state and
 * settings in `instance` (#423), and for `temporary` (#414).
 */
export const PROFILE_BUDGETS: Readonly<Record<ToolProfile, number>> = { core: 15_000, extended: 24_000, full: 61_000 };

/** Names that a newer tool replaced. They work, and are not offered to who looks for a tool. */
export const isOldName = (tool: string): boolean => Object.hasOwn(TOOL_TIERS, tool) && TOOL_TIERS[tool] === 'legacy';

/** A tool without a tier is in the full list only. */
export function inToolProfile(profile: ToolProfile, tool: string): boolean {
  if (profile === 'full') return !NOT_IN_FULL.has(tool);
  return Object.hasOwn(TOOL_TIERS, tool) && PROFILE_TIERS[profile].includes(TOOL_TIERS[tool]);
}

/**
 * The profile a connection asked for, in the X-Waymark-Tool-Profile header or as ?profile= on the MCP address. A name
 * that is none keeps the full list, because an address like that worked before, and `unknown` says so to the client.
 */
export function requestedToolProfile(header: string | undefined, query: unknown): { profile: ToolProfile; unknown?: string } {
  const asked = (header || (typeof query === 'string' ? query : '')).trim();
  if (!asked) return { profile: DEFAULT_TOOL_PROFILE };
  const profile = TOOL_PROFILES.find(name => name === asked.toLowerCase());
  return profile ? { profile } : { profile: DEFAULT_TOOL_PROFILE, unknown: asked.slice(0, 40) };
}

export const unknownProfileNote = (name: string): string =>
  `There is no tool profile ${JSON.stringify(name)}, so every tool is listed. Tool profiles are ${TOOL_PROFILES.join(', ')}. A browser profile is chosen with the profile argument of a tool.`;
