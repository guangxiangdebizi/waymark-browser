import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { connectionOptions, IdentityRegistry, underItsName, type Actor } from '../audit/Actor.js';
import { LOCAL_PRINCIPAL, type Principal } from '../core/auth/policy.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import type { EstimateAssumptions } from '../insights/Insights.js';
import type { UiBehaviorTracker } from '../insights/UiBehavior.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import type { HumanHelp } from '../tasks/HumanHelp.js';
import { createToolWrapper, summarizeArgs } from './pipeline.js';
import { DEFAULT_TOOL_PROFILE, inToolProfile, unknownProfileNote, type requestedToolProfile } from './toolProfiles.js';
import { ToolCatalog, type CatalogTool } from './toolCatalog.js';
import { checkToolNames } from './toolArguments.js';
import { listCompactly } from './toolListing.js';
import type { RequestExtra, ToolContext } from './tools/context.js';
import { registerGrep } from './tools/grep.js';
import { registerUpload } from './tools/upload.js';
import { registerDiff } from './tools/diff.js';
import { registerDiscover } from './tools/discover.js';
import { registerTabGroups } from './tools/tab_groups.js';
import { registerSkills } from './tools/skills.js';
import { registerPdf } from './tools/pdf.js';
import { registerWindows } from './tools/windows.js';
import { registerHistory } from './tools/history.js';
import { registerBatch } from './tools/batch.js';
import { registerProfiles } from './tools/profiles.js';
import { registerInstance } from './tools/instance.js';
import { registerNetwork } from './tools/network.js';
import { registerAutomations } from './tools/automations.js';
import { registerSchedules } from './tools/schedules.js';
import { registerScripts } from './tools/scripts.js';
import { registerTabs } from './tools/tabs.js';
import { registerAudit } from './tools/audit.js';
import { registerSessionTools } from './tools/session.js';
import { registerPerceptionTools } from './tools/perception.js';
import { registerActionTools } from './tools/actions.js';
import { registerCookiesAuthTools } from './tools/cookiesAuth.js';
import { registerChallengeHelpTools } from './tools/challengeHelp.js';
import { registerPluginsTools } from './tools/plugins.js';
import { registerTracesTools } from './tools/traces.js';
import { registerUiConfigTool } from './tools/uiConfig.js';

export { summarizeArgs };

export interface McpOptions {
  identities?: IdentityRegistry;
  assumptions?: Partial<EstimateAssumptions>;
  actor?: () => Actor;
  /** Whose token opened this connection (#112); left out, a program without one. */
  principal?: Principal;
  tasks?: TaskStore;
  help?: HumanHelp;
  desktop?: boolean;
  skills?: ToolContext['skills'];
  memory?: ToolContext['memory'];
  windows?: ToolContext['windows'];
  behaviorTracker?: UiBehaviorTracker;
  schedules?: ToolContext['schedules'];
  instance?: ToolContext['instance'];
  /** Which tools the client asked to load (#104). */
  toolProfile?: ReturnType<typeof requestedToolProfile>;
}

export function createMcpServer(runtime: BrowserRuntime, challenges: ChallengeBroker, options: McpOptions = {}): McpServer {
  const { profile, unknown } = options.toolProfile ?? { profile: DEFAULT_TOOL_PROFILE };
  const server = new McpServer({ name: 'waymark', version: runtimeBuildInfo().version }, unknown ? { instructions: unknownProfileNote(unknown) } : {});
  const catalog = new ToolCatalog(({ name, handler, ...config }) => { server.registerTool(name, config, handler); });
  checkToolNames(server, catalog);
  const registerTool: McpServer['registerTool'] = (name, config, handler) => {
    const tool = server.registerTool(name, config, handler), listed = inToolProfile(profile, name);
    catalog.add({ name, ...config, handler } as CatalogTool, listed);
    if (!listed) tool.remove();
    return tool;
  };
  const identities = options.identities ?? new IdentityRegistry();
  const actorFor = (extra?: RequestExtra): Actor => {
    // The server knows the client by its session; the name it goes by and what it asks for come with each request.
    const actor = options.actor?.(), { headers, url } = extra?.requestInfo ?? {};
    const said = identities.resolve({ headers, url, sessionId: actor?.session ?? extra?.sessionId });
    return actor ? { ...underItsName(actor, said), ...connectionOptions(headers, Object.fromEntries(url?.searchParams ?? [])) } : said;
  };
  const wrap = createToolWrapper({
    runtime, prepare: () => (challenges as { prepare?: () => void }).prepare?.(),
    identities, actorFor, tasks: options.tasks, assumptions: options.assumptions, principal: options.principal, profile
  });
  const context: ToolContext = {
    server: { registerTool }, runtime, wrap, tasks: options.tasks, skills: options.skills, memory: options.memory,
    windows: options.windows, help: options.help, desktop: options.desktop, assumptions: options.assumptions,
    behaviorTracker: options.behaviorTracker, schedules: options.schedules, instance: options.instance, fullList: profile === 'full'
  };
  for (const register of [registerGrep, registerUpload, registerDiff, registerTabGroups, registerSkills,
    registerPdf, registerWindows, registerHistory, registerBatch, registerProfiles, registerScripts, registerTabs, registerAudit, registerUiConfigTool]) {
    register(context);
  }
  registerSessionTools(context, identities, actorFor, Boolean(options.actor));
  registerPerceptionTools(context, challenges);
  registerActionTools(context, challenges);
  registerCookiesAuthTools(context);
  registerChallengeHelpTools(context, challenges);
  registerPluginsTools(context, challenges);
  registerTracesTools(context);
  registerNetwork(context);
  registerSchedules(context);
  registerAutomations(context, challenges);
  registerInstance(context);
  // The full list goes out as the SDK writes it, so that it stays what clients have today.
  if (profile === 'full') return server;
  // Last, because it says what the others leave out.
  registerDiscover(context, { catalog, principal: options.principal ?? LOCAL_PRINCIPAL, actorFor });
  listCompactly(server, catalog.listed);
  return server;
}
