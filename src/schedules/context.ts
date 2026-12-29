import { createHash } from 'node:crypto';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { canonical } from '../core/plaza/recipe.js';
import { isItems, isPage, type Plan } from './plan.js';

/**
 * What a run was made with, kept in its record as far as it is known. When numbers move, weeks later, this tells whether
 * the site changed or the way it was asked. Nothing is asked of a site for it. It never holds an address of this computer,
 * a folder, or what somebody typed into a form: of that there is a hash, and of a secret not even that.
 */
export interface RunContext {
  waymark?: string;
  /** Where the pages were opened, with its version: "chrome 159.0.7321.12". */
  browser?: string;
  /** `hash`: of what it does, without the words that describe it. */
  recipe?: { id: string; version: string; hash?: string };
  /** The programs of a recipe by phase: the name of the file, and what was in it at that moment. */
  programs?: Record<string, { file: string; sha256: string }>;
  module?: { id: string; sha256?: string };
  /** The saved script of a page. An empty name: the page was only read. */
  script?: { name: string; sha256?: string };
  /** Versions of the site packs it used. */
  packs?: Record<string, string>;
  profile?: string;
  /** The country the pages were reached from. */
  exit?: string;
  /** Of what it was given: the address, the list, the form. */
  inputs?: string;
}
/** A run as far as its context goes. A record of 0.41 and before has none, and says only which Waymark made it. */
export interface Made { at: string; context?: RunContext; version?: string }

export type ChangedPart = 'recipe' | 'module' | 'script' | 'program' | 'pack' | 'inputs' | 'profile' | 'exit' | 'browser' | 'waymark';
/** One thing that is not as it was. Without `from` and `to` it was edited under the name or version it had. `another`: no newer version of the same, so the runs after it ask something else. */
export interface Change { part: ChangedPart; name?: string; from?: string; to?: string; another?: true }
/** What does not decide whether two runs may be compared: it is known, and named only where somebody looks for a cause. */
const AROUND: ReadonlySet<ChangedPart> = new Set(['browser', 'waymark']);

export const hashOf = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex').slice(0, 16);

/** What is known of a run before it starts: what its plan says. A recipe says the rest itself, for it knows its secrets. */
export function planContext(plan: Plan): RunContext {
  const { recipe, module, script, url, items, visits, maxAgeDays, instruction } = plan, pages = isPage(plan) || isItems(plan);
  return {
    waymark: runtimeBuildInfo().version,
    ...(recipe ? { recipe: { id: recipe.id, version: recipe.version } } : {}), ...(module ? { module: { id: module } } : {}),
    ...(pages ? { script: { name: script ?? '' }, profile: plan.profile ?? 'default', inputs: hashOf({ url, items: items?.map(({ url, weight }) => ({ url, weight })), visits, maxAgeDays, instruction }) } : {})
  };
}

/** The country where all of them are in one. Several, or one that nobody has measured, are not known as one. */
export const oneCountry = (countries: ReadonlyArray<string | undefined>): string | undefined => new Set(countries).size === 1 ? countries[0] : undefined;

/** What is known of a run. Before contexts were kept, a record had the version of Waymark and nothing that says how it was made. */
export const contextOf = ({ context, version }: Pick<Made, 'context' | 'version'>): RunContext => context ?? (version ? { waymark: version } : {});

/**
 * The same thing under two names or versions, or edited under one. What is not known on either side is no change, and
 * neither is another name or version of what does the very same.
 */
function moved(part: ChangedPart, name: string | undefined, [from, was]: [string?, string?], [to, is]: [string?, string?]): Change[] {
  if (from === undefined || to === undefined || was && was === is) return [];
  if (from !== to) return [{ part, ...(name === undefined ? {} : { name }), from, to, ...(part === 'script' || part === 'profile' ? { another: true } : {}) }];
  return was && is && was !== is ? [{ part, name: name ?? to }] : [];
}

/** What is different between two runs, what decides about a comparison first. */
export function differences(before: RunContext, after: RunContext): Change[] {
  const was = before.recipe ?? before.module, is = after.recipe ?? after.module, part = after.recipe ? 'recipe' : 'module';
  const { programs: ran = {}, packs: had = {} } = before, { programs = {}, packs = {} } = after;
  // Another recipe has other phases and other fields: that it is another one says it all.
  if (was && is && (was.id !== is.id && !(before.recipe?.hash && before.recipe.hash === after.recipe?.hash) || Boolean(before.recipe) !== Boolean(after.recipe))) return [{ part, from: was.id, to: is.id, another: true }, ...around(before, after)];
  return [
    ...moved('recipe', undefined, [before.recipe?.version, before.recipe?.hash], [after.recipe?.version, after.recipe?.hash]),
    ...moved('module', undefined, [before.module?.id, before.module?.sha256], [after.module?.id, after.module?.sha256]),
    ...moved('script', undefined, [before.script?.name, before.script?.sha256], [after.script?.name, after.script?.sha256]),
    ...Object.entries(programs).flatMap(([phase, { file, sha256 }]) => moved('program', undefined, [ran[phase]?.file, ran[phase]?.sha256], [file, sha256])),
    ...Object.entries(packs).flatMap(([id, version]) => moved('pack', id.replace(/^site\./, ''), [had[id]], [version])),
    ...(before.inputs && after.inputs && before.inputs !== after.inputs ? [{ part: 'inputs' as const, another: true as const }] : []),
    ...moved('profile', undefined, [before.profile], [after.profile]), ...moved('exit', undefined, [before.exit], [after.exit]),
    ...around(before, after)
  ];
}
const around = (before: RunContext, after: RunContext): Change[] => [...moved('browser', undefined, [before.browser], [after.browser]), ...moved('waymark', undefined, [before.waymark], [after.waymark])];

/** What is known after one more run: a run that stopped early knows less than the one before it, and that changed nothing. */
function together(known: RunContext, given: RunContext): RunContext {
  const made = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) as RunContext, same = known.recipe?.id === made.recipe?.id;
  return {
    ...known, ...made,
    ...(made.recipe ? { recipe: { ...(same && known.recipe?.version === made.recipe.version ? known.recipe : {}), ...made.recipe } } : {}),
    ...(made.module ? { module: { ...(known.module?.id === made.module.id ? known.module : {}), ...made.module } } : {}),
    ...(made.script ? { script: { ...(known.script?.name === made.script.name ? known.script : {}), ...made.script } } : {}),
    ...(made.programs || known.programs ? { programs: { ...(same ? known.programs : {}), ...made.programs } } : {}),
    ...(made.packs || known.packs ? { packs: { ...(same ? known.packs : {}), ...made.packs } } : {})
  };
}

/** Runs in a row that were made the same way, so that they may be compared. `changed`: what was different from then on, and nothing for the first. */
export interface Epoch<T> { number: number; since: string; changed: Change[]; runs: T[] }

/** The oldest first, whichever way they come. */
export const inOrder = <T extends { at: string }>(runs: readonly T[]): T[] => runs.map((run, index) => ({ run, index })).sort((a, b) => a.run.at < b.run.at ? -1 : a.run.at > b.run.at ? 1 : b.index - a.index).map(({ run }) => run);

/**
 * The history of a schedule in parts that may be compared. A new one begins where the method changed: the recipe, module,
 * script, a site pack, what it was given, the account or the country of its exit. The browser and Waymark itself are no
 * part of that. What a run does not know, such as every run from before contexts were kept, is never a change; the last
 * value that is known holds until another one is.
 */
export function epochsOf<T extends Made>(runs: readonly T[]): Epoch<T>[] {
  const epochs: Epoch<T>[] = [];
  let known: RunContext = {};
  for (const run of inOrder(runs)) {
    const made = run.context ?? {}, changed = differences(known, made).filter(({ part }) => !AROUND.has(part));
    if (!epochs.length || changed.length) epochs.push({ number: epochs.length + 1, since: run.at, changed, runs: [] });
    epochs.at(-1)!.runs.push(run);
    known = together(known, made);
  }
  return epochs;
}

/** A single-run export must give the same epoch as the full history. Old records have no known method. */
export function runEpochs(runs: readonly (Made & { run?: string })[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const epoch of epochsOf(runs)) for (const row of epoch.runs) {
    if (row.run && row.context) result.set(row.run, epoch.number);
  }
  return result;
}

type Translate = (message: string, values?: unknown[]) => string;
/** How people read it: a translator with its language, and what they call an account. */
export interface Words { t: Translate; locale: string; profile?: (name: string) => string }
/** No country has this code, or this Node was built without the names. */
function countryName(code: string, locale: string): string {
  try { return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code; } catch { return code; }
}

/** One change in a few words, as part of a sentence. */
export function changeText({ part, name = '', from, to }: Change, { t, locale, profile = name => name }: Words): string {
  const both = [from, to];
  switch (part) {
    case 'recipe': return from ? t('自动化从 {0} 换成 {1}', both) : t('自动化改过（版本仍是 {0}）', [name]);
    case 'module': return from ? t('模块从 {0} 换成 {1}', both) : t('模块 {0} 改过', [name]);
    case 'script': return !from && !to ? t('脚本 {0} 改过', [name]) : !from ? t('加了脚本 {0}', [to]) : !to ? t('不再用脚本 {0}', [from]) : t('脚本从 {0} 换成 {1}', both);
    case 'program': return from ? t('脚本从 {0} 换成 {1}', both) : t('脚本 {0} 改过', [name]);
    case 'pack': return t('{0} 的站点包从 {1} 更新到 {2}', [name, ...both]);
    case 'inputs': return t('填写的内容改过');
    case 'profile': return t('账号从 {0} 换成 {1}', [profile(from!), profile(to!)]);
    case 'exit': return t('出口从{0}换到{1}', [countryName(from!, locale), countryName(to!, locale)]);
    case 'browser': return t('浏览器从 {0} 变成 {1}', both);
    case 'waymark': return t('Waymark 从 {0} 换到 {1}', both);
  }
}
export const changesText = (changes: readonly Change[], words: Words): string => changes.map(change => changeText(change, words)).join(words.t('、'));
