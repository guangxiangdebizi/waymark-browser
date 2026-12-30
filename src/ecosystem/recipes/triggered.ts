import { fillDeep, fillTemplate, programsOf, type InputField, type InputValues, type Recipe, type RecipeInputs } from '../../core/plaza/recipe.js';
import { wordRoom } from '../programs/command.js';
import { ScheduleRefused, type Plan } from '../../schedules/plan.js';
import type { RunTrigger } from '../../schedules/trigger.js';

/**
 * The inputs of a scheduled recipe may name what sets its runs off (schedules/trigger.ts): `{{before.summary}}` and
 * `{{before.rows|map:link}}` of the schedule before it, or `{{files}}` that came. They are filled in when a run starts.
 * What there is to name is known when the schedule is saved, so a slip is refused then and not found by a run at night.
 */
type Occasion = Pick<Plan, 'after' | 'arrives'>;
/** Of a run before. What lies below the second kind is up to that run. */
const PLAIN = ['summary', 'message', 'name', 'status', 'code', 'schedule', 'run', 'startedAt', 'endedAt'], DEEP = ['rows', 'result', 'files', 'excerpt'];

const textsIn = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(textsIn) : [];
/** What stands between two pairs of braces: a path and its filters. */
const placesIn = (value: unknown): string[] => textsIn(value).flatMap(text => [...text.matchAll(/\{\{([^{}]+)\}\}/g)].map(([, inner]) => inner.trim()));
const rootOf = (place: string): string | undefined => /^(before|files)\b/.exec(place)?.[1];
/** Whether it is known only when a run starts. In a password braces are signs like any other. */
const isOpen = (field: InputField | undefined, value: unknown): boolean => !isSecret(field) && placesIn(value).some(place => rootOf(place) !== undefined);
const isSecret = (field: InputField | undefined): boolean => field?.type === 'string' && field.format === 'secret';
const titleOf = (rules: RecipeInputs, name: string): string => rules.properties[name]?.title ?? name;
const takesFiles = (field: InputField | undefined): boolean => field?.type === 'array' ? field.items.type === 'string' && field.items.format === 'file' : field?.type === 'string' && field.format === 'file';

/** The inputs that are known before a run, with the rules for them. */
export function knownInputs(rules: RecipeInputs, given: InputValues): [RecipeInputs, InputValues] {
  const open = Object.keys(given).filter(name => rules.properties[name] && isOpen(rules.properties[name], given[name]));
  return [{ ...rules, required: rules.required.filter(name => !open.includes(name)) }, Object.fromEntries(Object.entries(given).filter(([name]) => !open.includes(name)))];
}

/** Refuses what no run could fill in. In a schedule that goes by the clock, braces are text like any other. */
export function checkPlaces(rules: RecipeInputs, given: InputValues, { after, arrives }: Occasion): void {
  for (const [name, value] of Object.entries(given)) for (const place of isSecret(rules.properties[name]) ? [] : placesIn(value)) {
    const root = rootOf(place), refuse = (why: string): never => { throw new ScheduleRefused(`{{${place}}} in ${titleOf(rules, name)}: ${why}`, 'NO_SUCH_PLACE', { place, input: name }); };
    if (!after && !arrives) { if (root) refuse('nothing comes before a schedule that goes by the clock. Let it run after another schedule for {{before.…}}, or when files arrive for {{files}}.'); continue; }
    if (root !== (after ? 'before' : 'files')) refuse(after ? `this schedule runs after another one, so there is {{before.…}}: ${[...PLAIN, ...DEEP].join(', ')}.` : 'this schedule runs when files arrive, so there is {{files}}.');
    const [path, ...filters] = place.split('|'), [, part, ...below] = path.trim().split('.');
    if (after ? !PLAIN.includes(part) && !DEEP.includes(part) || below.length && !DEEP.includes(part) : part !== undefined && !/^\d+$/.test(part) || below.length) refuse(after ? `a run has ${[...PLAIN, ...DEEP].join(', ')}.` : '{{files}} is the list of files, and {{files.0}} the first one.');
    // Text on a page must not choose which file of this computer goes out.
    if (after && part !== 'files' && takesFiles(rules.properties[name])) refuse('a file comes from {{before.files}}, which are those that the run before left.');
    try { fillTemplate(`{{${['files', ...filters].join('|')}}}`, { inputs: {}, vars: {}, files: [] }); } catch (error) { refuse((error as Error).message); }
  }
}

/** The files that came go to a script as words where its form says so, and a command line is only so long. */
export function roomFor(recipe: Recipe, given: InputValues): number {
  const named = Object.keys(given).filter(name => isOpen(recipe.inputs.properties[name], given[name]));
  return Math.min(...programsOf(recipe).filter(({ args }) => args.some(arg => typeof arg === 'object' && named.includes(arg.input))).map(step => wordRoom(step)));
}

const isNothing = (value: unknown): boolean => value === undefined || value === null || value === '';
/** A list that somebody typed has an entry on each line. A comma may belong to a filter. */
const linesOf = (field: InputField | undefined, value: unknown): unknown => field?.type === 'array' && typeof value === 'string' ? value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : value;

/** The inputs of one run. `empty`: one that must have something and got nothing, because the run before found nothing or no file is there. */
export function filledInputs(rules: RecipeInputs, given: InputValues, { after, arrives }: Occasion, { before, files }: RunTrigger): { inputs: InputValues; empty?: string } {
  if (!after && !arrives) return { inputs: given };
  const scope = { inputs: {}, vars: {}, files, before: before && { ...before, code: before.code ?? '', result: before.result ?? {}, excerpt: before.excerpt ?? { title: '', text: '' }, startedAt: before.startedAt ?? '', endedAt: before.endedAt ?? '' } };
  let empty: string | undefined;
  const inputs = Object.entries(given).map(([name, value]): [string, unknown] => {
    if (!isOpen(rules.properties[name], value)) return [name, value];
    if (after && !before) throw new ScheduleRefused(`The schedule before this one has not run yet, so there is nothing for {{${placesIn(value)[0]}}} in ${titleOf(rules, name)}. Run that one first.`, 'NOTHING_BEFORE', { input: name });
    const field = rules.properties[name], found = fillDeep(linesOf(field, value), scope), list = Array.isArray(found) ? found.filter(item => !isNothing(item)) : undefined;
    if (list && field?.type !== 'array' && list.length > 1) throw new ScheduleRefused(`${titleOf(rules, name)} takes one value, and {{${placesIn(value)[0]}}} gave ${list.length}. Name the first with .0, or put them together with |join:", ".`, 'SEVERAL_VALUES', { input: name });
    const filled = field?.type === 'array' ? list ?? found : list ? list[0] : found;
    if (rules.required.includes(name) && (isNothing(filled) || Array.isArray(filled) && !filled.length)) empty ??= titleOf(rules, name);
    return [name, filled];
  });
  return { inputs: Object.fromEntries(inputs), ...(empty === undefined ? {} : { empty }) };
}
