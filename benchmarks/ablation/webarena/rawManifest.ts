import { sha256 } from '../canonical.js';

/**
 * The official WebArena task list as it is (review r6 §6.3 W1, r3b §2.1). Question: which tasks exist, on which sites,
 * from which templates, judged how? Invariants: a task is read with a closed list of keys and value types (an unknown
 * key or a new evaluator type stops the compile instead of being ignored); task ids stay the official integers until a
 * plan row turns them into decimal strings; a template cluster is the raw `intent_template` text, never the numeric
 * `intent_template_id` (812 tasks have 241 template texts but only 190 numeric ids).
 */

export const SITES = ['reddit', 'shopping', 'shopping_admin', 'gitlab', 'wikipedia', 'map'] as const;
export type Site = typeof SITES[number];
export const EVAL_TYPES = ['string_match', 'url_match', 'program_html'] as const;
export type EvalType = typeof EVAL_TYPES[number];

export interface HtmlTarget {
  url: string;
  locator: string;
  required_contents: { exact_match?: string; must_include?: string[] };
  prep_actions?: string[];
}

export interface RawEval {
  eval_types: EvalType[];
  reference_answers: null | { exact_match?: string; must_include?: string[]; fuzzy_match?: string[] | 'N/A' };
  /** null in 7 tasks whose only evaluator is program_html */
  reference_url: string | null;
  program_html: HtmlTarget[];
  string_note?: string;
  /** Only "GOLD in PRED" passes parseRawManifest; an explicit null would make the original raise (official.ts). */
  url_note?: string | null;
  reference_answer_raw_annotation?: string;
  annotation_note?: string;
}

export interface RawTask {
  sites: Site[];
  task_id: number;
  require_login: boolean;
  storage_state: string | null;
  start_url: string;
  geolocation: unknown;
  intent_template: string;
  instantiation_dict: Record<string, unknown>;
  intent: string;
  require_reset: boolean;
  eval: RawEval;
  intent_template_id: number;
  string_note?: string;
}

const TASK_KEYS = ['sites', 'task_id', 'require_login', 'storage_state', 'start_url', 'geolocation', 'intent_template', 'instantiation_dict', 'intent', 'require_reset', 'eval', 'intent_template_id', 'string_note'];
const EVAL_KEYS = ['eval_types', 'reference_answers', 'reference_url', 'program_html', 'string_note', 'url_note', 'reference_answer_raw_annotation', 'annotation_note'];
const ANSWER_KEYS = ['exact_match', 'must_include', 'fuzzy_match'];
const TARGET_KEYS = ['url', 'locator', 'required_contents', 'prep_actions'];

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');

function checkTask(t: unknown, i: number, problems: string[]): void {
  const at = `task[${i}]`;
  if (!isObject(t)) { problems.push(`${at} is not an object`); return; }
  for (const key of Object.keys(t)) if (!TASK_KEYS.includes(key)) problems.push(`${at}: unknown key ${key}`);
  if (!Number.isSafeInteger(t.task_id) || (t.task_id as number) < 0) problems.push(`${at}: task_id is not a whole number`);
  if (!isStrings(t.sites) || !t.sites.length || t.sites.some(s => !SITES.includes(s as Site)) || new Set(t.sites).size !== t.sites.length) problems.push(`${at}: sites ${JSON.stringify(t.sites)}`);
  for (const key of ['require_login', 'require_reset'] as const) if (typeof t[key] !== 'boolean') problems.push(`${at}: ${key} is not a boolean`);
  for (const key of ['start_url', 'intent_template', 'intent'] as const) if (typeof t[key] !== 'string' || !(t[key] as string).length) problems.push(`${at}: ${key} is not a non-empty string`);
  if (t.storage_state !== null && typeof t.storage_state !== 'string') problems.push(`${at}: storage_state`);
  if (!isObject(t.instantiation_dict)) problems.push(`${at}: instantiation_dict`);
  if (!Number.isSafeInteger(t.intent_template_id)) problems.push(`${at}: intent_template_id`);
  const e = t.eval;
  if (!isObject(e)) { problems.push(`${at}: eval is not an object`); return; }
  for (const key of Object.keys(e)) if (!EVAL_KEYS.includes(key)) problems.push(`${at}: unknown eval key ${key}`);
  if (!isStrings(e.eval_types) || !e.eval_types.length || e.eval_types.some(x => !EVAL_TYPES.includes(x as EvalType))) problems.push(`${at}: eval_types ${JSON.stringify(e.eval_types)}`);
  if (typeof e.reference_url !== 'string' && !(e.reference_url === null && !(e.eval_types as string[]).includes('url_match'))) problems.push(`${at}: reference_url`);
  if (e.url_note !== undefined && e.url_note !== 'GOLD in PRED') problems.push(`${at}: url_note ${JSON.stringify(e.url_note)} (only "GOLD in PRED" is defined)`);
  const answers = e.reference_answers;
  if (answers !== null) {
    if (!isObject(answers)) problems.push(`${at}: reference_answers`);
    else {
      for (const key of Object.keys(answers)) if (!ANSWER_KEYS.includes(key)) problems.push(`${at}: unknown reference_answers key ${key}`);
      if (answers.exact_match !== undefined && typeof answers.exact_match !== 'string') problems.push(`${at}: exact_match`);
      if (answers.must_include !== undefined && !isStrings(answers.must_include)) problems.push(`${at}: must_include`);
      if (answers.fuzzy_match !== undefined && answers.fuzzy_match !== 'N/A' && !isStrings(answers.fuzzy_match)) problems.push(`${at}: fuzzy_match`);
    }
  }
  if (!Array.isArray(e.program_html)) { problems.push(`${at}: program_html`); return; }
  e.program_html.forEach((target, j) => {
    if (!isObject(target)) { problems.push(`${at}: program_html[${j}]`); return; }
    for (const key of Object.keys(target)) if (!TARGET_KEYS.includes(key)) problems.push(`${at}: program_html[${j}] unknown key ${key}`);
    if (typeof target.url !== 'string' || typeof target.locator !== 'string') problems.push(`${at}: program_html[${j}] url/locator`);
    const rc = target.required_contents;
    if (!isObject(rc) || Object.keys(rc).length !== 1 || !(typeof rc.exact_match === 'string' || isStrings(rc.must_include))) problems.push(`${at}: program_html[${j}] required_contents`);
    if (target.prep_actions !== undefined && !isStrings(target.prep_actions)) problems.push(`${at}: program_html[${j}] prep_actions`);
  });
}

/** Parses the raw list with the closed schema above; throws with every problem, never drops a task. */
export function parseRawManifest(bytes: Buffer): RawTask[] {
  let data: unknown;
  try { data = JSON.parse(bytes.toString('utf8')); } catch (err) { throw new Error(`test.raw.json is not JSON: ${(err as Error).message}`); }
  if (!Array.isArray(data)) throw new Error('test.raw.json is not a list');
  const problems: string[] = [];
  data.forEach((t, i) => checkTask(t, i, problems));
  const ids = data.map(t => (t as RawTask).task_id);
  if (new Set(ids).size !== ids.length) problems.push('task ids are not unique');
  if (problems.length) throw new Error(`test.raw.json does not have the expected shape: ${problems.slice(0, 10).join('; ')}${problems.length > 10 ? ` (+${problems.length - 10})` : ''}`);
  return data as RawTask[];
}

/** The site combination as the study names it: sorted, joined with '+'. */
export const siteKey = (sites: readonly string[]) => [...sites].sort().join('+');

/** Tasks whose site set is exactly `sites` (order-free): ['reddit'] does not select gitlab+reddit tasks. */
export function selectSites(tasks: RawTask[], sites: readonly Site[]): RawTask[] {
  const want = siteKey(sites);
  return tasks.filter(t => siteKey(t.sites) === want);
}

/** Template cluster id: SHA-256 of the raw template text (the cluster key of the bootstrap, r3b common item 5). */
export const templateClusterId = (templateText: string) => `tpl-${sha256(templateText).slice(0, 16)}`;

export function templateClusters(tasks: RawTask[]): Map<string, { template: string; task_ids: number[] }> {
  const out = new Map<string, { template: string; task_ids: number[] }>();
  for (const t of tasks) {
    const id = templateClusterId(t.intent_template);
    const entry = out.get(id) ?? out.set(id, { template: t.intent_template, task_ids: [] }).get(id)!;
    entry.task_ids.push(t.task_id);
  }
  return out;
}

/** An official evaluator path that would call a language model (llm_fuzzy_match / llm_ua_match). */
export const usesFuzzyMatch = (t: RawTask) => Boolean(t.eval.reference_answers && 'fuzzy_match' in t.eval.reference_answers);

export interface ManifestStats {
  tasks: number;
  single_site: number;
  multi_site: number;
  by_sites: Record<string, number>;
  templates_by_text: number;
  templates_by_numeric_id: number;
  /** cluster size -> number of text clusters of that size */
  cluster_sizes: Record<string, number>;
  fuzzy_match: number;
  fuzzy_match_na: number;
  require_login: number;
  eval_types: Record<string, number>;
  start_at_root: number;
  dynamic_target_url: number;
}

export function manifestStats(tasks: RawTask[]): ManifestStats {
  const count = <K extends string>(keys: K[]) => keys.reduce<Record<string, number>>((acc, k) => ({ ...acc, [k]: (acc[k] ?? 0) + 1 }), {});
  const clusters = templateClusters(tasks);
  return {
    tasks: tasks.length,
    single_site: tasks.filter(t => t.sites.length === 1).length,
    multi_site: tasks.filter(t => t.sites.length > 1).length,
    by_sites: count(tasks.map(t => siteKey(t.sites))),
    templates_by_text: clusters.size,
    templates_by_numeric_id: new Set(tasks.map(t => t.intent_template_id)).size,
    cluster_sizes: count([...clusters.values()].map(c => String(c.task_ids.length))),
    fuzzy_match: tasks.filter(usesFuzzyMatch).length,
    fuzzy_match_na: tasks.filter(t => t.eval.reference_answers?.fuzzy_match === 'N/A').length,
    require_login: tasks.filter(t => t.require_login).length,
    eval_types: count(tasks.map(t => t.eval.eval_types.join('+'))),
    start_at_root: tasks.filter(t => /^__[A-Z_]+__\/?$/.test(t.start_url)).length,
    dynamic_target_url: tasks.filter(t => t.eval.program_html.some(p => p.url.startsWith('func:'))).length
  };
}
