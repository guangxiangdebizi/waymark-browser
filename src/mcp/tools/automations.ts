import { z } from 'zod';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import { recipeInputsSchema } from '../../core/plaza/recipe.js';
import type { MountDraft } from '../../ecosystem/programs/draft.js';
import { recipesOf } from '../../ecosystem/recipes/service.js';
import { usage, WaymarkError } from '../../errors.js';
import { ScheduleError, ScheduleRefused } from '../../schedules/plan.js';
import { invalidField } from '../../schedules/service.js';
import type { ToolContext } from './context.js';

const AGENT = { person: false, label: 'mcp', via: 'agent' as const };
/** The clients of most agents give a call a minute. A run that takes longer goes on, and `result` has it. */
const WAIT_MS = 50_000;
const SCRIPT = { action: 'add', script: { name: 'stock.py', content: '# waymark name: Stock\n# waymark input shop (url): Address of the shop\nimport json, os\nprint(json.dumps({"summary": "3 items are low", "rows": [{"item": "shoes", "left": 2}]}))\n' } };

const scriptSchema = z.strictObject({ path: z.string().min(1).max(4000).optional(), name: z.string().min(1).max(120).optional(), content: z.string().min(1).optional() });
type Script = z.infer<typeof scriptSchema>;

/** What a person sees of it before they allow it, and what an agent needs to know of it. */
const told = ({ notes, source, inputs, ...draft }: MountDraft) => ({ ...draft, ...('path' in source ? { path: source.path } : { file: source.file }), inputs: inputs.properties, required: inputs.required, ...(notes.length ? { notes: notes.map(({ text }) => text) } : {}) });

/**
 * Automations for an agent: scripts as well as ready-made ones (#94, docs/mounting.md). It writes a script, hands it over
 * as text or by its path, and runs or schedules what a person has allowed. The same service as the console's page and
 * `waymark recipes`; allowing code, going beyond a draft and removing stay with the person.
 */
export function registerAutomations({ server, runtime, wrap, schedules }: ToolContext, challenges: ChallengeBroker) {
  server.registerTool('automations', {
    description: 'Scripts and ready-made automations of this Waymark: run them, schedule them, add your own. check {script} reads one without running it and says what it wants to be told; add {script} proposes it, and a person allows it once. run {id, inputs} answers with what came of it, or with a run id for result, log and stop. schedule {id, inputs, when: "every day 08:30"}. A script (.py .js .mjs .ps1 .sh .bat) gets its inputs as arguments and WAYMARK_INPUT_<NAME>, may call Waymark at WAYMARK_URL, leaves files in WAYMARK_FOLDER, and ends with one JSON object per line: summary, rows, found, next and more in the final object; progress ([done, total]) and now while running. Comments such as "# waymark input day (number, --day) = 7: How far back" name what it wants.',
    inputSchema: {
      action: z.enum(['list', 'show', 'check', 'add', 'run', 'result', 'log', 'stop', 'schedule']).optional(),
      id: z.string().max(80).optional(), run: z.string().max(80).optional(),
      script: scriptSchema.optional().describe('path of a file on this computer, or name and content'),
      name: z.string().max(80).optional(), description: z.string().max(600).optional(),
      inputs: z.record(z.string(), z.unknown()).optional(), when: z.string().max(200).optional(), profile: z.string().max(32).optional(), limitMinutes: z.number().int().min(1).optional()
    }
  }, wrap('automations', async args => {
    const recipes = recipesOf(runtime, challenges), action = args.action ?? 'list';
    const need = (field: 'id' | 'run'): string => { if (!args[field]) throw usage(`automations ${action} needs ${field}.`, { action: 'list' }); return args[field] as string; };
    const read = async (script: Script | undefined) => {
      if (!script?.path && !script?.content) throw usage(`automations ${action} needs script, with a path or with name and content.`, SCRIPT);
      return await recipes.mounted.inspect(script.path ? { path: script.path } : { file: script.name, content: script.content }, AGENT);
    };
    try {
      switch (action) {
        case 'check': return told(await read(args.script));
        case 'add': {
          const draft = await read(args.script), given = { ...draft, ...(args.id ? { id: args.id } : {}), ...(args.name ? { name: args.name } : {}), ...(args.description ? { description: args.description } : {}), ...(args.limitMinutes ? { limitMinutes: args.limitMinutes } : {}), inputs: recipeInputsSchema.parse(draft.inputs) };
          return { ...await recipes.mounted.add(given, AGENT), draft: told(given) };
        }
        case 'show': { const recipe = await recipes.show(need('id')), planned = (await schedules?.()?.list())?.items.filter(plan => plan.recipe?.id === recipe.id).map(({ id, name, enabled, said, nextAt }) => ({ id, name, enabled, when: said, nextAt })) ?? []; return { ...recipe, runs: recipe.runs.slice(0, 5).map(({ run, status, startedAt, report, error }) => ({ run, status, startedAt, ...(report ? { summary: report.summary } : {}), ...(error ? { error: error.message } : {}) })), ...(planned.length ? { schedules: planned } : {}) }; }
        case 'run': {
          const { run, done } = await recipes.start(need('id'), { inputs: args.inputs ?? {}, profile: args.profile, limitMinutes: args.limitMinutes }, AGENT);
          const finished = await Promise.race([done, new Promise<undefined>(resolve => { (setTimeout(resolve, WAIT_MS) as unknown as NodeJS.Timeout).unref(); })]);
          return finished ? recipes.told(finished.run) : { run: run.run, status: 'running', next: `It goes on by itself. automations {"action": "result", "run": "${run.run}"} has what comes of it.` };
        }
        case 'result': return recipes.told(need('run'));
        case 'log': return recipes.log(need('run'));
        case 'stop': return recipes.stop(need('run'));
        case 'schedule': return await recipes.schedule(need('id'), { inputs: args.inputs ?? {}, name: args.name, when: args.when, profile: args.profile, limitMinutes: args.limitMinutes }, AGENT);
        default: return { automations: recipes.list({ q: args.name }).map(({ id, name, description, effects, installed, ready, mounted, inputs }) => ({ id, name, description, effects, allowed: Boolean(installed || ready), inputs: Object.keys(inputs.properties), ...(mounted ? { script: mounted.file } : {}) })), waiting: recipes.plaza.registry.requests().filter(({ status }) => status === 'pending').map(({ packageId, at }) => ({ id: packageId, at })) };
      }
    } catch (error) {
      if (error instanceof z.ZodError) throw usage(action === 'schedule' ? invalidField(error) : error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join('; '), SCRIPT);
      if (error instanceof ScheduleRefused) throw new WaymarkError('USAGE', error.message, { ...error.told, reason: error.code });
      if (error instanceof ScheduleError) throw usage(error.message);
      throw error;
    }
  }));
}
