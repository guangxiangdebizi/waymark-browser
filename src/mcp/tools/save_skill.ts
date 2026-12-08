import { type ToolContext } from './context.js';
import { skillFields } from '../../tasks/skills.js';
import { usage } from '../../errors.js';

export function registerSaveSkill({ server, runtime, wrap, tasks, skills }: ToolContext) {
  server.registerTool('save_skill', {
    description: 'Save a reusable skill from this task. Describe the goal, reusable steps and notes; Waymark adds the visited sites and recorded browser actions. Returns the new SKILL.md and metadata; no skill is executed.',
    inputSchema: skillFields.shape
  }, wrap('save_skill', async (args, actor) => {
    const task = actor.taskId ? tasks?.get(actor.taskId) : undefined;
    if (!task || !skills) throw usage('Connect an MCP task before saving a skill.');
    const skill = await skills.save(task, args);
    runtime.audit.record({ action: 'save_skill', status: 'success', detail: { name: skill.name, fromTask: task.id } });
    return skill;
  }));
}
