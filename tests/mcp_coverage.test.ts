import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ROUTE_POLICY_TABLE } from '../src/core/auth/routePolicy.js';
import { createMcpServer } from '../src/mcp/server.js';

/**
 * What a person can do through Waymark's HTTP API, and how an AI does the same over MCP: `tool` or `tool.action`.
 * `person:` is left to people on purpose, with the reason. `gap:` could be there and is not yet.
 * A route that is missing here fails the test, so a new feature decides about MCP when it is made.
 */
const COVERAGE: Record<string, string> = {
  'GET /api/schedules/tidy': 'schedules.tidy',
  'GET /api/assistant': 'person: chooses who receives messages and holds the provider key',
  'GET /api/assistant/local': 'person: chooses who receives messages and holds the provider key',
  'POST /api/assistant/current': 'person: chooses who receives messages and holds the provider key',
  'POST /api/assistant/connections/recognise': 'person: chooses who receives messages and holds the provider key',
  'POST /api/assistant/connections/test': 'person: chooses who receives messages and holds the provider key',
  'POST /api/assistant/connections': 'person: chooses who receives messages and holds the provider key',
  'PATCH /api/assistant/connections/:id': 'person: chooses who receives messages and holds the provider key',
  'DELETE /api/assistant/connections/:id': 'person: chooses who receives messages and holds the provider key',
  'POST /api/assistant/connections/:id/restore': 'person: chooses who receives messages and holds the provider key',
  'GET /api/assistant/conversations': 'person: owns the private conversation and its lifecycle',
  'POST /api/assistant/conversations': 'person: owns the private conversation and its lifecycle',
  'GET /api/assistant/conversations/:id': 'person: owns the private conversation and its lifecycle',
  'POST /api/assistant/conversations/:id/messages': 'person: owns the private conversation and its lifecycle',
  'POST /api/assistant/conversations/:id/stop': 'person: owns the private conversation and its lifecycle',
  'POST /api/assistant/conversations/:id/again': 'person: owns the private conversation and its lifecycle',
  'POST /api/assistant/conversations/:id/answer': 'person: only the owner may answer a request for consent',
  'PATCH /api/assistant/conversations/:id': 'person: owns the private conversation and its lifecycle',
  'DELETE /api/assistant/conversations/:id': 'person: owns the private conversation and its lifecycle',
  'POST /api/assistant/conversations/:id/restore': 'person: owns the private conversation and its lifecycle',
  'GET /api/assistant/conversations/:id/parts/:part': 'person: owns the private conversation and its lifecycle',
  'GET /api/assistant/conversations/:id/export': 'person: owns the private conversation and its lifecycle',
  'GET /api/network': 'network.status', 'POST /api/network': 'network.assign',
  'GET /api/pacing': 'schedules.pace',
  'GET /api/schedules': 'schedules.list', 'POST /api/schedules': 'schedules.create', 'POST /api/schedules/when': 'schedules.create', 'POST /api/schedules/:id': 'schedules.edit',
  'POST /api/schedules/:id/enabled': 'schedules.enable', 'POST /api/schedules/:id/run': 'schedules.run', 'POST /api/schedules/:id/seen': 'person: has looked at a failure', 'POST /api/schedules/:id/stop': 'person: for `waymark run`, whose run it is; an agent disables the schedule', 'POST /api/jobs': 'person: `waymark run` of a job nobody planned; an agent creates a schedule and runs it', 'POST /api/schedules/:id/remove': 'schedules.remove',
  'GET /api/schedules/:id/runs': 'schedules.runs', 'GET /api/schedules/:id/runs/:run': 'schedules.run_result', 'GET /api/schedules/:id/runs/:run/files/:name': 'person: opens a report or picture of a run; schedules.run_result names the files',
  'POST /api/schedules/:id/review': 'schedules.review', 'POST /api/schedules/:id/restore': 'schedules.restore', 'POST /api/schedules/:id/purge': 'person: deletes the runs of a schedule for good',
  'GET /api/bulk': 'person: acts on what they chose in a list; an AI acts on one thing at a time', 'POST /api/bulk': 'person: acts on what they chose in a list; an AI acts on one thing at a time',
  'POST /api/bulk/:id/undo': 'person: takes back what they did to several', 'POST /api/bulk/:id/dismiss': 'person: puts the result away',
  'GET /api/downloads': 'download.list', 'GET /api/downloads/:id/file': 'download.get', 'POST /api/downloads/:id/remove': 'download.delete', 'POST /api/downloads/:id/folder': 'person: opens a folder on their screen',
  'GET /api/tracks': 'schedules.tracks', 'POST /api/tracks': 'schedules.track', 'GET /api/tracks/:id': 'schedules.track_result', 'POST /api/tracks/pool': 'schedules.pool',
  'GET /api/profiles': 'profiles.list', 'GET /api/profiles/health': 'profiles.health', 'PATCH /api/profiles/:name': 'profiles.configure', 'POST /api/profiles/:name/park': 'profiles.park',
  'DELETE /api/profiles/:name/site-permissions': 'person: what a site may use of this computer is their answer, and so is taking it back',
  'DELETE /api/profiles/:name': 'profiles.delete', 'POST /api/profiles/:name/migrate-engine': 'profiles.migrate', 'POST /api/profiles/:name/reset-breaker': 'profiles.reset_breaker',
  'GET /api/profiles/:name/memory': 'profiles.memory', 'PATCH /api/profiles/:name/memory': 'profiles.remember', 'DELETE /api/profiles/:name/memory': 'profiles.forget',
  'POST /api/profiles/:name/open-tab': 'tabs.new', 'POST /api/windows': 'windows.create',
  'GET /api/extensions': 'profiles.extensions', 'POST /api/extensions': 'profiles.extensions', 'DELETE /api/extensions/:id': 'profiles.purge',
  'POST /api/profiles': 'profiles.create', 'POST /api/profiles/:name/duplicate': 'profiles.duplicate', 'GET /api/profiles/trash': 'profiles.trash',
  'POST /api/profiles/trash/:name/restore': 'profiles.restore', 'DELETE /api/profiles/trash/:name': 'profiles.purge', 'GET /api/profiles/groups': 'profiles.groups',
  'POST /api/profiles/groups': 'profiles.groups', 'GET /api/profiles/templates': 'profiles.templates', 'POST /api/profiles/templates': 'profiles.templates',
  'DELETE /api/profiles/templates/:name': 'profiles.purge', 'GET /api/profiles/export': 'profiles.export', 'POST /api/profiles/import': 'profiles.import',
  'GET /api/audit/events': 'audit', 'GET /api/audit/events/:id': 'audit', 'GET /api/agents': 'history', 'GET /api/sessions/:key': 'history', 'GET /api/tasks': 'history', 'GET /api/tasks/:id': 'history',
  'POST /api/requests': 'audit',
  'GET /api/insights': 'stats', 'GET /api/summary': 'stats', 'GET /api/identity': 'whoami',
  'GET /api/skills': 'list_skills', 'GET /api/skills/:name': 'list_skills', 'POST /api/tasks/:id/skill': 'save_skill',
  'GET /api/human-help': 'await_human_help', 'POST /api/human-help': 'request_human_help', 'GET /api/challenges': 'challenge.list',
  'GET /api/ui-config': 'ui_config.get', 'POST /api/ui-config': 'ui_config.update', 'GET /api/ui-config/capabilities': 'ui_config.capabilities', 'POST /api/ui-config/reset': 'ui_config.reset',
  'GET /api/ui-behavior/insights': 'ui_config.insights', 'POST /api/ui-behavior/acknowledge': 'ui_config.acknowledge',

  'POST /api/human-help/:id/claim': 'person: answers a request the AI made', 'POST /api/human-help/:id/resolve': 'person: answers a request the AI made', 'POST /api/human-help/:id/cancel': 'person: answers a request the AI made',
  'POST /api/challenges/:id/human_start': 'person: proves that a person acted', 'POST /api/challenges/:id/human_complete': 'person: proves that a person acted', 'POST /api/challenges/:id/cancel': 'person: proves that a person acted',
  'GET /api/challenges/:id/controls': 'person: the take-over card',
  'GET /api/safety': 'person: an AI does not set its own limits', 'POST /api/safety': 'person: an AI does not set its own limits', 'POST /api/safety/reset-loop': 'person: an AI does not set its own limits',
  'GET /api/safety/pending': 'person: answers what an AI asked', 'POST /api/safety/pending/:id/decide': 'person: answers what an AI asked',
  'GET /api/claims': 'tabs', 'POST /api/claims/:id/:verb': 'person: takes over what a task holds',
  'POST /api/safety/interrupt': 'person: the stop button', 'POST /api/control': 'person: the pause button',
  'POST /api/tasks/:id/stop': 'person: stops an AI', 'POST /api/tasks/:id/takeover': 'person: takes a tab from an AI', 'POST /api/tasks/:id/watch': 'person: looks over an AI\'s shoulder',
  'GET /api/access': 'person: who may use Waymark', 'POST /api/access': 'person: who may use Waymark', 'GET /api/tokens': 'person: who may use Waymark', 'POST /api/tokens': 'person: who may use Waymark', 'POST /api/tokens/:id/revoke': 'person: who may use Waymark',
  'GET /api/clients': 'person: who may use Waymark', 'POST /api/clients/:kind/connect': 'person: who may use Waymark', 'GET /api/clients/install-skills': 'person: the length of that text', 'POST /api/clients/install-skills': 'person: writes into the folders of their other programs',
  'GET /api/secrets': 'person: stored passwords', 'POST /api/secrets/rotate': 'person: stored passwords', 'GET /api/login-settings': 'person: stored passwords', 'POST /api/login-settings': 'person: stored passwords',
  'GET /api/sign-ins': 'person: saved sign-ins', 'POST /api/sign-ins': 'person: saved sign-ins', 'POST /api/sign-ins/:id/:verb': 'person: saved sign-ins',
  'GET /api/host-login': 'person: the owner\'s sign-in host', 'POST /api/host-login': 'person: the owner\'s sign-in host',
  'POST /api/copilot/:pageId/ticket': 'person: single-use live view connection',
  'GET /api/copilot/tabs': 'person: choose a tab in each watching tile',
  'GET /api/copilot/:pageId/meta': 'person: remote control of a tab', 'GET /api/copilot/:pageId/frame': 'person: remote control of a tab', 'POST /api/copilot/:pageId/act': 'person: remote control of a tab',
  'POST /api/ui-behavior/events': 'person: counts a person\'s clicks', 'POST /api/ui-behavior/clear': 'person: counts a person\'s clicks',
  'GET /api/notifications': 'person: where messages about this computer go', 'POST /api/notifications': 'person: where messages about this computer go',
  'POST /api/notifications/test': 'person: shows a notification on their screen', 'GET /api/events': 'person: live updates of the console',
  'GET /api/audit/screens/:name': 'person: pictures for the console',
  'POST /api/backup': 'person: a backup holds every sign-in and secret of the instance', 'POST /api/backup/restore': 'person: a backup holds every sign-in and secret of the instance',
  'GET /api/sync': 'profiles.list', 'POST /api/sync/offered': 'person: gives the passphrase of a storage', 'POST /api/sync/folder': 'person: opens a folder dialog on their screen', 'POST /api/sync/:name/:verb': 'person: turns sync on and chooses between versions',
  'POST /api/profiles/:name/cdp-lease': 'person: for their scripts; an AI has navigate, act and evaluate', 'DELETE /api/cdp-lease/:id': 'person: for their scripts; an AI has navigate, act and evaluate',

  // The plaza (#125): an AI finds and proposes packages; installing, trusting, trying and rolling back are a person's.
  'GET /api/plaza': 'plugins.plaza_search', 'GET /api/plaza/packages/:id/diff': 'person: reads what an update changes before installing it',
  'POST /api/plaza/requests/:id/approve': 'person: answers an install an AI proposed', 'POST /api/plaza/requests/:id/decline': 'person: answers an install an AI proposed',
  'POST /api/plaza/packages/:id/install': 'person: installs a package; an AI asks with plugins.plaza_propose', 'POST /api/plaza/packages/:id/update': 'person: installs a package; an AI asks with plugins.plaza_propose',
  'POST /api/plaza/packages/:id/rollback': 'person: rolls back a package', 'POST /api/plaza/packages/:id/trust': 'person: trusts code by its hash', 'DELETE /api/plaza/packages/:id': 'person: removes a package',
  'POST /api/plaza/packages/:id/try': 'person: tries a provider before using it', 'POST /api/plaza/packages/:id/activate': 'person: puts a provider in use', 'POST /api/plaza/slots/:slot/reset': 'person: puts a provider in use',
  'POST /api/plaza/packages/:id/run': 'plugins.run',
  'GET /api/plaza/ui-slots': 'person: cards packages add to the console', 'POST /api/plaza/packages/:id/settings': 'person: settings on a package card',
  // Recipes (#94): an AI finds, inspects, runs and adds them with automations; grants above draft, installing and removing are a person's.
  'GET /api/recipes': 'automations.list', 'GET /api/recipes/:id': 'automations.show', 'GET /api/recipes/runs': 'automations.show', 'GET /api/recipes/runs/:run': 'automations.result',
  'POST /api/recipes/inspect': 'automations.check', 'POST /api/recipes/add': 'automations.add', 'GET /api/recipes/runs/:run/log': 'automations.log',
  'GET /api/recipes/:id/draft': 'person: opens the form of a script they added; an AI adds it again with its id', 'DELETE /api/recipes/:id': 'person: removes an automation; an AI turns its schedules off with schedules.disable', 'POST /api/recipes/removed/:removed/restore': 'person: takes back what they have just removed',
  'GET /api/recipes/runs/:run/files/:name': 'person: opens a file a run left; an AI has its name and size in automations.result',
  'GET /api/recipes/collected': 'schedules.collected', 'GET /api/recipes/runs/:run/screenshots/:file': 'person: looks at the screenshot of a failed check', 'POST /api/recipes/:id/run': 'automations.run',
  'POST /api/recipes/runs/:run/resume': 'schedules.run', 'POST /api/recipes/runs/:run/stop': 'automations.stop',
  'POST /api/recipes/:id/install': 'person: installs a recipe; an AI asks with plugins.plaza_propose', 'POST /api/recipes/:id/schedule': 'automations.schedule',
  'POST /api/recipes/schedules/:id/grant': 'person: grants or takes away what a schedule may do beyond draft', 'POST /api/recipes/from-script': 'person: saves a script as a recipe',
  'GET /api/settings': 'instance.settings', 'POST /api/settings': 'instance.change',
  'GET /api/updates': 'instance.updates', 'POST /api/updates/ask': 'person: asks at once, whatever the setting says',
  'GET /api/storage': 'instance.space', 'POST /api/storage/cleanup': 'person: deletes the record of what an AI did', 'GET /api/storage/copies': 'person: names folders of this computer', 'POST /api/storage/copies': 'person: removes versions and backups of this computer', 'POST /api/audit/prune': 'person: deletes the record of what an AI did',
  'GET /api/tabs': 'tabs.list', 'POST /api/tabs/tidy': 'person: closes what tasks of every agent left; an agent closes its own with tabs.close',
  'POST /api/tabs/close': 'tabs.close', 'POST /api/tabs/activate': 'tabs.active', 'POST /api/tabs/suspend': 'person: frees the memory of tabs of any task; an agent parks a profile with profiles.park', 'POST /api/tabs/reopen': 'person: takes back a tab they have just closed', 'GET /api/downtime': 'person: names schedules of every account',
  'GET /api/instances': 'person: goes from one console to another; an AI works with the instance it is connected to', 'POST /api/instances/:port': 'person: names an instance', 'GET /api/instances/counts': 'person: two numbers for the other consoles of this computer',
  'POST /api/instances/:port/open': 'person: chooses what the window in front of them shows', 'POST /api/window/show': 'person: `waymark start` brings the window in front of them', 'POST /api/window/yield': 'person: one Waymark makes room for another in the window they share',
  'GET /api/status': 'instance.status', 'GET /api/health': 'instance.health', 'GET /api/state': 'instance.stored', 'GET /api/memory': 'instance.status', 'GET /api/memory/benchmark': 'person: numbers of the memory benchmark',
  'GET /api/restart': 'instance.status', 'POST /api/restart/quit': 'person: ends Waymark, and with it the connection of the AI', 'GET /api/doctor/fingerprint': 'person: `waymark doctor` compares what sites see of each profile'
};

test('every API route says how an AI does the same over MCP, or why it does not', async () => {
  const routes = Object.keys(ROUTE_POLICY_TABLE).filter(key => key.includes(' /api/'));
  assert.deepEqual(routes.filter(route => !Object.hasOwn(COVERAGE, route)), [], 'add each to COVERAGE in this file');
  assert.deepEqual(Object.keys(COVERAGE).filter(route => !routes.includes(route)), [], 'these routes no longer exist');
  const server = createMcpServer({ audit: {} } as never, {} as never);
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  try {
    const tools = new Map((await client.listTools()).tools.map(tool => [tool.name, tool.inputSchema.properties?.action as { enum?: string[] } | undefined]));
    for (const [route, how] of Object.entries(COVERAGE)) {
      if (/^(person|gap): ./.test(how)) continue;
      const [tool, action] = how.split('.');
      assert.ok(tools.has(tool), `${route}: there is no tool ${tool}`);
      if (action) assert.ok(tools.get(tool)?.enum?.includes(action), `${route}: ${tool} has no action ${action}`);
    }
  } finally { await client.close(); }
  const count = (kind: RegExp) => Object.values(COVERAGE).filter(how => kind.test(how)).length;
  const gaps = count(/^gap:/), person = count(/^person:/), covered = routes.length - gaps - person;
  console.log(`MCP coverage: ${covered} of ${covered + gaps} routes an AI may use; ${gaps} gaps; ${person} for people only`);
  assert.equal(gaps, 0, 'a new part of the console decides about MCP when it is made');
});
