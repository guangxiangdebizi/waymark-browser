import { z } from 'zod';
import { usage } from '../../errors.js';
import type { Actor } from '../../audit/Actor.js';
import { skillFields, skillName } from '../../tasks/skills.js';
import type { ToolContext } from './context.js';

/** One implementation, under `skills` with an action and under the three names it had before (#104). */
export function registerSkills({ server, runtime, wrap, tasks, skills }: ToolContext) {
  const save = async (args: z.infer<typeof skillFields>, actor: Actor) => {
    const task = actor.taskId ? tasks?.get(actor.taskId) : undefined;
    if (!task || !skills) throw usage('Connect an MCP task before saving a skill.');
    const skill = await skills.save(task, args);
    runtime.audit.record({ action: 'save_skill', status: 'success', detail: { name: skill.name, fromTask: task.id } });
    return skill;
  };
  /** One line for each skill; the text of one costs its own call. */
  const index = (site?: string) => {
    const result = skills?.indexPrompt(site) ?? { count: 0, index: '' };
    runtime.audit.record({ action: 'list_skills', status: 'success', detail: { count: result.count } });
    return result;
  };
  const look = (name?: string) => {
    const result = name ? skills?.get(name) : skills?.list() ?? [];
    if (!result) throw usage('Unknown skill.');
    runtime.audit.record({ action: 'list_skills', status: 'success', detail: { count: Array.isArray(result) ? result.length : 1 } });
    return result;
  };
  const markRun = (name: string) => {
    if (!skills) throw usage('Skill storage is not configured.');
    const skill = skills.markRun(name);
    runtime.audit.record({ action: 'mark_skill_run', status: 'success', detail: { name, runs: skill.runs } });
    return skill;
  };

  server.registerTool('save_skill', {
    description: 'Save a reusable skill from this task: its goal, steps and notes. Waymark adds the visited sites and recorded actions. Returns the new SKILL.md.',
    inputSchema: skillFields.shape
  }, wrap('save_skill', save));
  server.registerTool('list_skills', {
    description: 'List saved skills with sites and run counts, or with name read one SKILL.md.',
    inputSchema: { name: skillName.optional() }
  }, wrap('list_skills', async ({ name }) => look(name)));
  server.registerTool('mark_skill_run', {
    description: 'Record that you applied a saved skill. The skill is not run.',
    inputSchema: { name: skillName }
  }, wrap('mark_skill_run', async ({ name }) => markRun(name)));

  server.registerTool('skills', {
    description: 'Saved skills: how a task was done, for the next time. Without a name: one line for each, or only those for site. With name: its SKILL.md ("get"). "save" keeps this task under name with a description, and optionally goal, steps and notes (Waymark adds the visited sites and recorded actions); "mark_run" records that you applied name. Nothing here runs a skill.',
    inputSchema: {
      action: z.enum(['list', 'get', 'save', 'mark_run']).optional(), name: skillName.optional(), site: z.string().max(300).optional(),
      description: skillFields.shape.description.optional(), goal: skillFields.shape.goal, steps: skillFields.shape.steps, notes: skillFields.shape.notes
    }
  }, wrap('skills', async ({ action: given, site, ...fields }, actor) => {
    const action = given ?? (fields.name ? 'get' : 'list');
    if (action === 'list') return index(site);
    if (!fields.name) throw usage(`skills ${action} needs a name.`, { action, name: 'weekly-report' });
    if (action === 'get') return look(fields.name);
    if (action === 'mark_run') return markRun(fields.name);
    if (!fields.description) throw usage('skills save needs a description.', { action, name: fields.name, description: 'What it does' });
    return await save(skillFields.parse(fields), actor);
  }));
}
