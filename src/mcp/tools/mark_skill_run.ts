import { type ToolContext } from './context.js';
import { skillName } from '../../tasks/skills.js';
import { usage } from '../../errors.js';

export function registerMarkSkillRun({ server, runtime, wrap, skills }: ToolContext) {
  server.registerTool('mark_skill_run', {
    description: 'After applying a saved skill, record one run and update its last-run time. Returns updated metadata and does not run the skill.',
    inputSchema: { name: skillName }
  }, wrap('mark_skill_run', async ({ name }) => {
    if (!skills) throw usage('Skill storage is not configured.');
    const skill = skills.markRun(name);
    runtime.audit.record({ action: 'mark_skill_run', status: 'success', detail: { name, runs: skill.runs } });
    return skill;
  }));
}
