import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { IdentityRegistry, type Actor } from '../audit/Actor.js';
import type { EstimateAssumptions } from '../insights/Insights.js';
import type { UiBehaviorTracker } from '../insights/UiBehavior.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import type { HumanHelp } from '../tasks/HumanHelp.js';
import { createToolWrapper, summarizeArgs } from './pipeline.js';
import type { RequestExtra, ToolContext } from './tools/context.js';
import { registerGrep } from './tools/grep.js';
import { registerUpload } from './tools/upload.js';
import { registerDiff } from './tools/diff.js';
import { registerTabGroups } from './tools/tab_groups.js';
import { registerSaveSkill } from './tools/save_skill.js';
import { registerListSkills } from './tools/list_skills.js';
import { registerMarkSkillRun } from './tools/mark_skill_run.js';
import { registerPdf } from './tools/pdf.js';
import { registerWindows } from './tools/windows.js';
import { registerHistory } from './tools/history.js';
import { registerBatch } from './tools/batch.js';
import { registerProfiles } from './tools/profiles.js';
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
  tasks?: TaskStore;
  help?: HumanHelp;
  desktop?: boolean;
  skills?: ToolContext['skills'];
  windows?: ToolContext['windows'];
  behaviorTracker?: UiBehaviorTracker;
}

export function createMcpServer(runtime: BrowserRuntime, challenges: ChallengeBroker, options: McpOptions = {}): McpServer {
  const server = new McpServer({ name: 'waymark', version: '0.10.0' });
  const identities = options.identities ?? new IdentityRegistry();
  const actorFor = (extra?: RequestExtra): Actor => {
    const actor = options.actor?.();
    if (actor) return { ...actor, window: identities.resolve({ sessionId: actor.session }).window ?? actor.window };
    return identities.resolve({ headers: extra?.requestInfo?.headers, url: extra?.requestInfo?.url, sessionId: extra?.sessionId });
  };
  const wrap = createToolWrapper({
    runtime, prepare: () => (challenges as { prepare?: () => void }).prepare?.(),
    identities, actorFor, tasks: options.tasks, assumptions: options.assumptions
  });
  const context: ToolContext = {
    server, runtime, wrap, tasks: options.tasks, skills: options.skills,
    windows: options.windows, help: options.help, desktop: options.desktop, assumptions: options.assumptions,
    behaviorTracker: options.behaviorTracker
  };
  for (const register of [registerGrep, registerUpload, registerDiff, registerTabGroups, registerSaveSkill, registerListSkills,
    registerMarkSkillRun, registerPdf, registerWindows, registerHistory, registerBatch, registerProfiles, registerScripts, registerTabs, registerAudit, registerUiConfigTool]) {
    register(context);
  }
  registerSessionTools(context, identities, actorFor, Boolean(options.actor));
  registerPerceptionTools(context);
  registerActionTools(context, challenges);
  registerCookiesAuthTools(context);
  registerChallengeHelpTools(context, challenges);
  registerPluginsTools(context, challenges);
  registerTracesTools(context);
  return server;
}
