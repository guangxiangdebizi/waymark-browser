import { stat } from 'node:fs/promises';
import { currentActor } from '../../audit/Actor.js';
import { after } from '../../core/deadline.js';
import { canonical, isFullPath, programsOf, secretInputs, validateInputs, type InputField, type InputValues, type Recipe } from '../../core/plaza/recipe.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { Held } from '../../schedules/held.js';
import type { Grant, Plan, RecipePlan } from '../../schedules/plan.js';
import type { SetField } from '../../schedules/recipePlans.js';
import { cut } from '../../schedules/results.js';
import { personLooks, starterOf, type Starter } from '../../schedules/starter.js';
import type { RunTrigger } from '../../schedules/trigger.js';
import { knownInputs } from './triggered.js';

/**
 * What a person's grant for a schedule covers (#476). One for "this content" (`covers: content`) keeps what they had
 * before them: the inputs, the account, and the size and time of every file named there. Each run compares that with
 * what it is about to do, whoever changed it and by whatever way, so nobody has to remember to say so. One for
 * "whatever is put in" (`any`) asks nothing; every grant given before that question was asked is of this kind.
 */
type Seen = NonNullable<Grant['seen']>;
const NOTHING: Seen = { inputs: {}, profile: '', files: {} };
const accountOf = (plan: Plan): string => plan.profile ?? DEFAULT_PROFILE;
const forContent = (grant: Grant | undefined): grant is Grant => grant?.covers === 'content';

/** A share that is gone answers after a minute. One look is not worth that, and what does not answer is not what the person saw. */
const LOOK_MS = 10_000;
async function stampOf(path: string): Promise<[number, number] | null> {
  let stop = () => {};
  const late = new Promise<null>(resolve => { stop = after(LOOK_MS, () => resolve(null)); });
  try { return await Promise.race([stat(path).then(({ size, mtimeMs }): [number, number] => [size, Math.floor(mtimeMs)], () => null), late]); } finally { stop(); }
}
const isFile = (field: InputField | undefined): boolean => field?.type === 'string' && field.format === 'file';
/** The files a run would send: those its inputs name, and scripts that run from where they are. */
function filesIn(recipe: Recipe, given: InputValues): string[] {
  const inputs = validateInputs(...knownInputs(recipe.inputs, given)), named = Object.entries(recipe.inputs.properties).flatMap(([name, field]) => {
    if (isFile(field)) return [inputs[name]];
    if (field.type !== 'array' || !Array.isArray(inputs[name])) return [];
    const { items } = field;
    if (items.type !== 'object') return isFile(items) ? inputs[name] : [];
    const keys = Object.keys(items.properties).filter(key => isFile(items.properties[key]));
    return (inputs[name] as InputValues[]).flatMap(row => keys.map(key => row[key]));
  });
  return [...new Set([...named, ...programsOf(recipe).map(({ run }) => run)].filter((path): path is string => typeof path === 'string' && isFullPath(path)))];
}
async function stamps(recipe: Recipe, inputs: InputValues): Promise<Seen['files']> {
  return Object.fromEntries(await Promise.all(filesIn(recipe, inputs).map(async path => [path, await stampOf(path)] as const)));
}

/** What says nothing in a form is the same whether it is left out or empty. */
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === '' || value === false || Array.isArray(value) && !value.length;
const same = (a: unknown, b: unknown): boolean => isEmpty(a) && isEmpty(b) || canonical(a) === canonical(b);
const differing = (a: InputValues, b: InputValues): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(name => !same(a[name], b[name]));

/** So much of a value is shown beside the question. Who wants all of it opens the form. */
const SHOWN_SIGNS = 4000;
function textOf(value: unknown, most = SHOWN_SIGNS): string | undefined {
  if (isEmpty(value)) return undefined;
  const line = (item: unknown): string => item && typeof item === 'object' ? Object.values(item).map(String).join(' · ') : String(item);
  return cut(Array.isArray(value) ? value.map(line).join('\n') : line(value), most);
}

/** `titled`: what a field is called in the language of the person. */
export type Titled = (name: string) => string;

/** What a schedule runs with, also where nobody filled anything in: a default counts as much (#392). All of a long text is in its inputs. */
export function setIn(recipe: Recipe, inputs: InputValues, titled: Titled): SetField[] {
  const secret = secretInputs(recipe.inputs);
  return Object.entries(recipe.inputs.properties).flatMap(([key, field]) => {
    const value = textOf(inputs[key] ?? ('default' in field ? field.default : undefined), 200);
    return value === undefined ? [] : [{ key, name: titled(key), ...(secret.includes(key) ? {} : { value }) }];
  });
}

/** What stands in the schedule now and is not what the person saw. Undefined: nothing, or their grant is not for one content. */
export function changedSince(plan: RecipePlan, recipe: Recipe, titled: Titled): Held | undefined {
  const { grant, inputs, filled } = plan.recipe;
  if (!forContent(grant)) return undefined;
  const { inputs: was, profile } = grant.seen ?? NOTHING, secret = secretInputs(recipe.inputs), names = differing(was, inputs), account = accountOf(plan);
  if (!names.length && profile === account) return undefined;
  return { grantAt: grant.at, ...(names.length ? { changed: names.map(key => ({ key, name: titled(key), ...(secret.includes(key) ? {} : { was: textOf(was[key]), is: textOf(inputs[key]) }) })) } : {}),
    ...(profile === account ? {} : { account: { was: profile, is: account } }), ...(filled?.by ? { by: filled.by } : {}) };
}

const byName = (starter: Starter | undefined): string | undefined => starter?.by === 'agent' || starter?.by === 'trigger' ? starter.name : undefined;

/**
 * Why this run goes no further than its draft. `given`: the inputs of the schedule; `filled`: those of the run, where
 * places such as {{before.summary}} have what came for them.
 */
export async function heldFor(plan: RecipePlan, recipe: Recipe, { given, filled, trigger, titled }: { given: InputValues; filled: InputValues; trigger: RunTrigger; titled: Titled }): Promise<Held | undefined> {
  const { grant } = plan.recipe;
  if (!forContent(grant)) return undefined;
  const changed = changedSince(plan, recipe, titled), open = Object.keys(filled).filter(name => filled[name] !== given[name]), { behind } = trigger;
  // Files that an agent has only now named are not looked at: they are not what the person saw in any case.
  const now = changed ? {} : await stamps(recipe, plan.recipe.inputs), seen = grant.seen?.files ?? {};
  const files = Object.keys(now).filter(path => canonical(now[path]) !== canonical(seen[path] ?? null));
  const early = behind && ['agent', 'trigger'].includes(behind.by);
  if (!changed && !open.length && !files.length && !early) return undefined;
  return { grantAt: grant.at, ...changed, ...(files.length ? { files } : {}), ...(early ? { early: behind.name ? { name: behind.name } : {} } : {}),
    ...(open.length ? { open: open.map(key => ({ key, name: titled(key), is: textOf(filled[key]) })) } : {}) };
}

/** A grant that is sent back as it was is no new one. */
const sameGrant = (a: Grant, b: Grant): boolean => a.effect === b.effect && a.by === b.by && a.at === b.at && a.covers === b.covers;

/**
 * The plan as it is saved, with what Waymark notes of its grant. A grant that a person gives now is for what they send
 * with it. One that was there stays as it was, and so does what they saw: only a person who changes a schedule in which
 * nothing waits has seen all of it.
 */
export async function noted(plan: RecipePlan, before: Plan | undefined, recipe: Recipe): Promise<RecipePlan> {
  const { grant: given, filled: _sent, ...rest } = plan.recipe, old = before?.recipe?.id === plan.recipe.id ? before.recipe : undefined;
  if (!given) return { ...plan, recipe: rest };
  const caller = starterOf(currentActor()), now = async (): Promise<Seen> => ({ inputs: rest.inputs, profile: accountOf(plan), files: await stamps(recipe, rest.inputs) });
  if (!old?.grant || !sameGrant(given, old.grant)) {
    const { seen: _seen, ...grant } = given, covers = grant.covers ?? 'content';
    return { ...plan, recipe: { ...rest, grant: { ...grant, covers, ...(caller.by === 'agent' ? { by: `${caller.name} (cli)` } : {}), ...(covers === 'content' ? { seen: await now() } : {}) } } };
  }
  const unchanged = accountOf(before!) === accountOf(plan) && !differing(old.inputs, rest.inputs).length, looks = personLooks(), by = byName(caller);
  const filled = unchanged ? old.filled : looks ? undefined : { ...(by ? { by } : {}), at: new Date().toISOString() };
  const waits = changedSince({ ...before!, recipe: old }, recipe, name => name), seen = !unchanged && looks && !waits && forContent(old.grant) ? await now() : undefined;
  return { ...plan, recipe: { ...rest, grant: seen ? { ...old.grant, seen } : old.grant, ...(filled ? { filled } : {}) } };
}

/** Whether a run that waits at its draft is what the schedule still says, apart from what came for its open places. */
export function isStill(plan: RecipePlan, recipe: Recipe, run: { inputs: InputValues; profile: string }, open: string[]): boolean {
  const now = validateInputs(...knownInputs(recipe.inputs, plan.recipe.inputs)), secret = secretInputs(recipe.inputs);
  return run.profile === accountOf(plan) && Object.keys(now).every(name => open.includes(name) || secret.includes(name) || same(run.inputs[name], now[name]));
}
