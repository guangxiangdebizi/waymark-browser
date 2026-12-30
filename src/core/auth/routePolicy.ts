import type { Scope } from './policy.js';

/**
 * What each HTTP route needs from a token (#112). A route that is not listed needs `admin`: a new route is closed to
 * limited tokens until someone decides otherwise, and tests/access_policy.test.ts fails while one is missing here.
 *
 * `profiles: 'checked'` says that the service behind the route checks or filters by profile, so that a token limited to
 * some profiles may call it. Every other route shows or changes something all profiles share and is refused to such a token.
 */
export type RouteRule = 'public' | { scope?: Scope; profiles?: 'checked' };
const read: RouteRule = { scope: 'read' };
const act: RouteRule = { scope: 'act' };
const admin: RouteRule = { scope: 'admin' };
const anyToken: RouteRule = { profiles: 'checked' };
const readOwn: RouteRule = { scope: 'read', profiles: 'checked' };
const actOwn: RouteRule = { scope: 'act', profiles: 'checked' };
const profilesOwn: RouteRule = { scope: 'profiles', profiles: 'checked' };

export const ROUTE_POLICY_TABLE: Readonly<Record<string, RouteRule>> = {
  // Liveness, and the proof that tells a client its own Waymark answers. Build information only.
  'GET /health': 'public', 'GET /healthz': 'public', 'GET /readyz': 'public',
  // The tools decide by TOOL_POLICY_TABLE; opening a connection needs only a valid token.
  'POST /mcp': anyToken, 'GET /mcp': anyToken, 'DELETE /mcp': anyToken,

  // Schedules: the store checks the profile of each plan.
  'GET /api/schedules': readOwn, 'GET /api/schedules/tidy': readOwn, 'GET /api/pacing': readOwn, 'GET /api/schedules/:id/runs': readOwn, 'GET /api/schedules/:id/runs/:run': readOwn, 'GET /api/schedules/:id/runs/:run/files/:name': readOwn,
  'POST /api/schedules': actOwn, 'POST /api/schedules/when': readOwn, 'POST /api/schedules/:id': actOwn, 'POST /api/schedules/:id/review': actOwn,
  'POST /api/jobs': actOwn, 'POST /api/schedules/:id/run': actOwn, 'POST /api/schedules/:id/stop': actOwn, 'POST /api/schedules/:id/seen': actOwn, 'POST /api/schedules/:id/enabled': actOwn, 'POST /api/schedules/:id/remove': actOwn, 'POST /api/schedules/:id/restore': actOwn, 'POST /api/schedules/:id/purge': actOwn,
  'GET /api/tracks': read, 'GET /api/tracks/:id': read, 'POST /api/tracks': act, 'POST /api/tracks/pool': act,

  // Rows are filtered by profile, and keeping answers asks for the right to act there.
  'POST /api/requests': readOwn,
  'GET /api/network': admin, 'POST /api/network': admin,
  // The plaza (#125): anyone with read may look; installing, trusting, rolling back and running are a person's, and the
  // plaza itself refuses a token caller for those even with admin.
  'GET /api/plaza': read, 'GET /api/plaza/packages/:id/diff': read,
  'POST /api/plaza/requests/:id/approve': admin, 'POST /api/plaza/requests/:id/decline': admin,
  'POST /api/plaza/packages/:id/install': admin, 'POST /api/plaza/packages/:id/update': admin, 'POST /api/plaza/packages/:id/rollback': admin,
  'POST /api/plaza/packages/:id/trust': admin, 'POST /api/plaza/packages/:id/try': admin, 'POST /api/plaza/packages/:id/activate': admin,
  'POST /api/plaza/packages/:id/run': admin, 'DELETE /api/plaza/packages/:id': admin, 'POST /api/plaza/slots/:slot/reset': admin,
  'GET /api/plaza/ui-slots': read, 'POST /api/plaza/packages/:id/settings': admin,
  // Recipes (#94): looking needs read; running acts in a profile, which the run checks; installing, saving and grants above
  // draft are a person's, and the recipe service refuses a token caller for those whatever its scope.
  'GET /api/recipes': read, 'GET /api/recipes/:id': read, 'GET /api/recipes/runs': read, 'GET /api/recipes/runs/:run': read, 'GET /api/recipes/runs/:run/screenshots/:file': read, 'GET /api/recipes/collected': read,
  'POST /api/recipes/:id/run': act, 'POST /api/recipes/runs/:run/resume': act, 'POST /api/recipes/runs/:run/stop': act,
  'POST /api/recipes/:id/install': admin, 'POST /api/recipes/:id/schedule': act, 'POST /api/recipes/schedules/:id/grant': act, 'POST /api/recipes/from-script': admin,
  // A script is code, and to read one is to read a file of this computer.
  'POST /api/recipes/inspect': admin, 'POST /api/recipes/add': admin, 'GET /api/recipes/:id/draft': admin, 'DELETE /api/recipes/:id': admin, 'POST /api/recipes/removed/:removed/restore': admin,
  'GET /api/recipes/runs/:run/log': read, 'GET /api/recipes/runs/:run/files/:name': read,
  'GET /api/profiles': readOwn, 'GET /api/profiles/health': readOwn,
  'GET /api/profiles/:name/memory': readOwn, 'PATCH /api/profiles/:name/memory': actOwn, 'DELETE /api/profiles/:name/memory': actOwn,
  'POST /api/profiles/:name/park': profilesOwn, 'PATCH /api/profiles/:name': profilesOwn,
  // DevTools for another program: whoever holds it runs scripts in the profile's pages.
  'POST /api/profiles/:name/cdp-lease': { scope: 'evaluate', profiles: 'checked' }, 'DELETE /api/cdp-lease/:id': { scope: 'evaluate', profiles: 'checked' },
  'POST /api/profiles/:name/reset-breaker': admin, 'POST /api/profiles/:name/migrate-engine': admin, 'DELETE /api/profiles/:name': admin, 'DELETE /api/profiles/:name/site-permissions': admin,
  // Making, copying, trashing and moving profiles in or out changes the list every profile is on (#114).
  'POST /api/profiles': admin, 'POST /api/profiles/:name/duplicate': admin, 'GET /api/profiles/trash': admin, 'POST /api/profiles/trash/:name/restore': admin,
  'DELETE /api/profiles/trash/:name': admin, 'GET /api/profiles/groups': admin, 'POST /api/profiles/groups': admin, 'GET /api/profiles/templates': admin,
  'POST /api/profiles/templates': admin, 'DELETE /api/profiles/templates/:name': admin, 'GET /api/profiles/export': admin, 'POST /api/profiles/import': admin,
  // An extension sees every page of the profiles it is given (#120).
  'GET /api/extensions': admin, 'POST /api/extensions': admin, 'DELETE /api/extensions/:id': admin,
  // Opens a tab as the person does, past the gate for agents.
  'POST /api/profiles/:name/open-tab': admin,

  // The ledger, tasks and statistics cover every profile.
  'GET /api/identity': read, 'GET /api/status': read, 'GET /api/summary': read, 'GET /api/events': read, 'GET /api/health': read, 'GET /api/state': admin, 'GET /api/memory': read,
  'GET /api/memory/benchmark': admin,
  'GET /api/agents': read, 'GET /api/sessions/:key': read, 'GET /api/insights': read,
  'GET /api/audit/events': read, 'GET /api/audit/events/:id': read, 'GET /api/audit/screens/:name': read, 'POST /api/audit/prune': admin,
  'GET /api/tasks': read, 'GET /api/tasks/:id': read, 'POST /api/tasks/:id/stop': act, 'POST /api/tasks/:id/watch': act, 'POST /api/tasks/:id/takeover': admin,
  // The instances of this computer (#242): others ask only for two numbers.
  'GET /api/instances': admin, 'POST /api/instances/:port': admin, 'POST /api/instances/:port/open': admin, 'GET /api/instances/counts': read,
  'GET /api/tabs': read, 'POST /api/tabs/tidy': admin, 'POST /api/tabs/close': admin, 'POST /api/tabs/suspend': admin, 'POST /api/tabs/reopen': admin, 'POST /api/tabs/activate': admin,
  // One act on several accounts, schedules or tabs (#238): the person's, and it shows names of every profile.
  'GET /api/bulk': admin, 'POST /api/bulk': admin, 'POST /api/bulk/:id/undo': admin, 'POST /api/bulk/:id/dismiss': admin,
  // The files of a caller's own profiles, as the tool download lists them (#292). Opening a folder happens on the person's screen.
  'GET /api/downloads': readOwn, 'GET /api/downloads/:id/file': readOwn, 'POST /api/downloads/:id/folder': admin, 'POST /api/downloads/:id/remove': admin,
  'GET /api/skills': read, 'GET /api/skills/:name': read, 'POST /api/tasks/:id/skill': act,
  'GET /api/human-help': read, 'POST /api/human-help': act, 'POST /api/human-help/:id/claim': admin, 'POST /api/human-help/:id/resolve': admin, 'POST /api/human-help/:id/cancel': admin,
  // Checks the Ed25519 signature of every claim itself; the host that signs them holds no token.
  'GET /api/host-login': 'public', 'POST /api/host-login': 'public',
  'GET /api/challenges': read, 'GET /api/challenges/:id/controls': admin,
  'POST /api/challenges/:id/human_start': admin, 'POST /api/challenges/:id/human_complete': admin, 'POST /api/challenges/:id/cancel': admin,
  'GET /api/doctor/fingerprint': act,

  // Settings, windows and what the person does in them.
  'GET /api/settings': admin, 'POST /api/settings': admin, 'POST /api/control': admin,
  'GET /api/login-settings': admin, 'POST /api/login-settings': admin,
  'GET /api/sign-ins': admin, 'POST /api/sign-ins': admin, 'POST /api/sign-ins/:id/:verb': admin,
  'GET /api/safety': read, 'POST /api/safety': admin, 'POST /api/safety/interrupt': admin, 'GET /api/safety/pending': admin, 'POST /api/safety/pending/:id/decide': admin, 'GET /api/claims': read, 'POST /api/claims/:id/:verb': admin, 'POST /api/safety/reset-loop': admin,
  'GET /api/downtime': admin, 'GET /api/secrets': admin, 'POST /api/secrets/rotate': admin,
  // Backups hold every profile's sign-ins (#116).
  'POST /api/backup': admin, 'POST /api/backup/restore': admin,
  // Which storage holds which profile, and what only a person decides about it (#123).
  'GET /api/sync': admin, 'POST /api/sync/offered': admin, 'POST /api/sync/folder': admin, 'POST /api/sync/:name/:verb': admin,
  'GET /api/ui-config': read, 'GET /api/ui-config/capabilities': read, 'POST /api/ui-config': admin, 'POST /api/ui-config/reset': admin,
  'GET /api/ui-behavior/insights': admin, 'POST /api/ui-behavior/events': admin, 'POST /api/ui-behavior/acknowledge': admin, 'POST /api/ui-behavior/clear': admin,
  'GET /api/updates': read, 'POST /api/updates/ask': admin,
  'GET /api/storage': read, 'POST /api/storage/cleanup': admin, 'GET /api/storage/copies': admin, 'POST /api/storage/copies': admin, 'GET /api/notifications': admin, 'POST /api/notifications': admin, 'POST /api/notifications/test': admin,
  'GET /api/clients': admin, 'POST /api/clients/:kind/connect': admin, 'GET /api/clients/install-skills': admin, 'POST /api/clients/install-skills': admin, 'POST /api/windows': admin,
  // Programs of this computer only, which the routes check: the Waymarks that share a window have no token of each other.
  'POST /api/window/show': 'public', 'POST /api/window/yield': 'public',
  'GET /api/restart': admin, 'POST /api/restart/quit': admin,
  // The local console only: the handlers also refuse scoped tokens (including admin) and require a person for writes.
  'GET /api/assistant': admin, 'GET /api/assistant/local': admin, 'POST /api/assistant/current': admin,
  'POST /api/assistant/connections/recognise': admin, 'POST /api/assistant/connections/test': admin, 'POST /api/assistant/connections': admin,
  'PATCH /api/assistant/connections/:id': admin, 'DELETE /api/assistant/connections/:id': admin, 'POST /api/assistant/connections/:id/restore': admin,
  'GET /api/assistant/conversations': admin, 'POST /api/assistant/conversations': admin, 'GET /api/assistant/conversations/:id': admin,
  'POST /api/assistant/conversations/:id/messages': admin, 'POST /api/assistant/conversations/:id/stop': admin, 'POST /api/assistant/conversations/:id/again': admin,
  'POST /api/assistant/conversations/:id/answer': admin, 'PATCH /api/assistant/conversations/:id': admin, 'DELETE /api/assistant/conversations/:id': admin,
  'POST /api/assistant/conversations/:id/restore': admin, 'GET /api/assistant/conversations/:id/parts/:part': admin, 'GET /api/assistant/conversations/:id/export': admin,
  'POST /api/copilot/:pageId/ticket': admin,
  'GET /api/copilot/tabs': admin,
  'GET /api/copilot/:pageId/meta': admin, 'GET /api/copilot/:pageId/frame': admin, 'POST /api/copilot/:pageId/act': admin,
  'GET /api/access': admin, 'POST /api/access': admin, 'GET /api/tokens': admin, 'POST /api/tokens': admin, 'POST /api/tokens/:id/revoke': admin,

  // The console's pages; the desktop window sends the master token for them.
  'GET /': admin, 'GET /home': admin, 'GET /agents': admin, 'GET /insights': admin, 'GET /audit': admin, 'GET /copilot/:pageId': admin,
  'GET /legacy/agents': admin, 'GET /legacy/insights': admin, 'GET /legacy/audit': admin, 'GET /assets/*': admin
};

const compiled = Object.entries(ROUTE_POLICY_TABLE).map(([key, rule]) => {
  const [method, path] = key.split(' ');
  const pattern = path.split('/').map(part => part.startsWith(':') ? '[^/]+' : part === '*' ? '.+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
  return { method, pattern: new RegExp(`^${pattern}/?$`), rule };
});

/** Fixed paths are listed before those with a parameter where both fit. HEAD is answered by the GET route. */
export function routeRule(method: string, path: string): RouteRule {
  const verb = method === 'HEAD' ? 'GET' : method;
  return compiled.find(item => item.method === verb && item.pattern.test(path))?.rule ?? admin;
}
