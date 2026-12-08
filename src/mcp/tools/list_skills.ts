import { type ToolContext } from './context.js';
import { skillName } from '../../tasks/skills.js';
import { usage } from '../../errors.js';

export function registerListSkills({ server, runtime, wrap, skills }: ToolContext) {
  server.registerTool('list_skills', {
    description: 'List saved skills with sites and run counts. Pass name to read one SKILL.md without running it.',
    inputSchema: { name: skillName.optional() }
  }, wrap('list_skills', async ({ name }) => {
    const result = name ? skills?.get(name) : skills?.list() ?? [];
    if (!result) throw usage('Unknown skill.');
    runtime.audit.record({ action: 'list_skills', status: 'success', detail: { count: Array.isArray(result) ? result.length : 1 } });
    return result;
  }));
}
