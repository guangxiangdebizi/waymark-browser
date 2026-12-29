import { doesMoreThanLook } from '../readTypes.js';
import type { AccessNeed, Scope } from './policy.js';

/**
 * What each MCP tool needs from a token (#112), by tool and, where actions differ, by action. A tool or action that is
 * not listed needs `admin` for every profile, so a new one is closed to limited tokens until it is entered here.
 *
 * `any`: every valid token. `global`: it covers something all profiles share. Where neither is said, the runtime checks
 * the profile of the tab, plan or list behind the call (src/browser/session/pageAccess.ts).
 */
type Rule = Scope | 'any' | { scope: Scope; global: true };
type ToolRule = Rule | { actions: Readonly<Record<string, Rule>>; fallback: Rule };
const all = (scope: Scope): Rule => ({ scope, global: true });

export const TOOL_POLICY_TABLE: Readonly<Record<string, ToolRule>> = {
  whoami: 'any', name_session: 'any', report_usage: 'any', await_human_help: 'any',
  snapshot: 'read', read: 'read', grep: 'read', diff: 'read', screenshot: 'read', wait: 'read', pdf: 'read', auth_status: 'read',
  navigate: 'act', act: 'act', batch: 'act', upload: 'act', request_human_help: 'act',
  tabs: { actions: { list: 'read' }, fallback: 'act' },
  download: { actions: { list: 'read', get: 'read' }, fallback: 'act' },
  windows: { actions: { list: all('read'), arrange: all('act') }, fallback: 'act' },
  challenge: { actions: { list: 'read', status: 'read' }, fallback: 'act' },
  evaluate: 'evaluate',
  // Sources names the browsers of this computer, which belong to no profile of Waymark.
  cookies: { actions: { sources: all('cookies'), export: 'cookies', import: 'cookies' }, fallback: all('admin') },
  // Making, copying, trashing, grouping and moving profiles in or out covers the list every profile is on (#114).
  profiles: { actions: { list: 'read', health: 'read', pool: 'read', memory: 'read', remember: 'act', forget: 'act', benchmark: all('read'), configure: 'profiles', park: 'profiles', retire: 'profiles',
    create: all('admin'), duplicate: all('admin'), delete: all('admin'), trash: all('admin'), restore: all('admin'), purge: all('admin'), groups: all('admin'),
    templates: all('admin'), export: all('admin'), import: all('admin'), extensions: all('admin'), migrate: all('admin'), reset_breaker: all('admin') }, fallback: all('admin') },
  // Nodes and feeds are shared by every profile; status shows only the profiles a token may see.
  network: { actions: { status: 'read', nodes: 'read', assign: 'profiles', rotate: 'profiles', proxy: 'admin', revoke: 'admin', rules: 'admin' }, fallback: all('admin') },
  // The store checks the profile of each plan. What the strategies have read is of no profile.
  schedules: { actions: { list: 'read', tidy: 'read', pace: 'read', runs: 'read', run_result: 'read', tracks: all('read'), track_result: all('read'), collected: all('read'), track: all('act'), pool: all('act') }, fallback: 'act' },
  // To check a script is to read a file of this computer, and to add one is to bring code. Running one acts in a profile, which the run checks.
  automations: { actions: { list: 'read', show: 'read', result: 'read', log: 'read', run: 'act', stop: 'act', schedule: 'act' }, fallback: all('admin') },
  instance: { actions: { health: all('read'), status: all('read'), space: all('read'), settings: all('read') }, fallback: all('admin') },
  // Keeping answers changes what is written for a profile; the runtime checks that profile.
  audit: { actions: { keep: 'act' }, fallback: 'read' }, history: 'read', stats: all('read'), capabilities: 'read',
  tab_groups: { actions: { list: all('read') }, fallback: all('act') },
  // Scripts and skills are shared, and hold what was typed and visited in whichever profile they came from.
  scripts: { actions: { list: all('read'), get: all('read'), run: 'act' }, fallback: all('act') },
  list_skills: all('read'), save_skill: all('act'), mark_skill_run: all('act'),
  skills: { actions: { list: all('read'), get: all('read') }, fallback: all('act') },
  traces: { actions: { summary: all('read') }, fallback: all('admin') },
  plugins: { actions: { list: all('read'), inspect: all('read'), validate: all('read'), slots: all('read'), breaker_status: all('read') }, fallback: all('admin') },
  ui_config: { actions: { get: 'read', capabilities: 'read' }, fallback: all('admin') }
};

/** What a tool does when the call names no action; ui_config changes the layout when it is given some of it. */
const DEFAULT_ACTIONS: Readonly<Record<string, string>> = {
  instance: 'stored', windows: 'list', network: 'status', schedules: 'list', automations: 'list', tab_groups: 'list', profiles: 'list', scripts: 'list', skills: 'list', traces: 'summary', ui_config: 'get'
};
const defaultAction = (tool: string, args: Record<string, unknown>) =>
  tool === 'ui_config' && Object.keys(args).length ? 'update' : Object.hasOwn(DEFAULT_ACTIONS, tool) ? DEFAULT_ACTIONS[tool] : undefined;

export function toolNeed(tool: string, given: string | undefined, args: Record<string, unknown> = {}): AccessNeed {
  const entry = Object.hasOwn(TOOL_POLICY_TABLE, tool) ? TOOL_POLICY_TABLE[tool] : all('admin');
  // With an address, read opens it first; with scrolls or whole it moves the page, and with as it saves.
  if (tool === 'read' && (typeof args.url === 'string' && args.url || doesMoreThanLook(args))) return { scope: 'act' };
  const action = given ?? defaultAction(tool, args) ?? '';
  const rule = typeof entry === 'object' && 'actions' in entry ? (Object.hasOwn(entry.actions, action) ? entry.actions[action] : entry.fallback) : entry;
  if (rule === 'any') return {};
  return typeof rule === 'string' ? { scope: rule } : { scope: rule.scope, global: true };
}
