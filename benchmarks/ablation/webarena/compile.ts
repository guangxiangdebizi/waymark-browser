import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Ref } from '../adapters/types.js';
import { canonicalJson, canonicalSha256, sha256 } from '../canonical.js';
import { RAW_MANIFEST_SHA256, verifyPinned, WEBARENA_RELEASE } from './pin.js';
import { parseRawManifest, siteKey, SITES, templateClusterId, usesFuzzyMatch, type RawEval, type RawTask, type Site } from './rawManifest.js';

/**
 * W1 · read-only compile of the pinned WebArena list (review r6 §6.3, §5.2). Question: what does the model get, what
 * does only the judge get, and what does each task depend on? Invariants:
 * - The model's material (public rows) is the task text, the start address and the allowed origins: no eval spec, no
 *   reference answer, no login state, no template text, no digest of any of them.
 * - Evaluator material (private rows) is written to its own file for the verifier; the executor never mounts it.
 * - Placeholders are resolved in this one controlled step, exactly as the official scripts/generate_test_data.py does
 *   (string replacement over the raw text, in its order), against the endpoints the site pool holds: a deployed site's
 *   loopback origin, or a refusing local endpoint for a site that is not deployed (never a public host). Any address
 *   left with a placeholder, or an endpoint that is not loopback http without a trailing slash, stops the compile.
 * - The task's semantic digest is over the raw task before replacement; run addresses are stored apart.
 * - Task ids stay official integers in the raw file and become decimal strings in compiled rows.
 */

/** The official replacement order (generate_test_data.py lines 10-15). HOMEPAGE is not replaced by it. */
export const PLACEHOLDERS: ReadonlyArray<[string, Site]> = [
  ['__GITLAB__', 'gitlab'], ['__REDDIT__', 'reddit'], ['__SHOPPING__', 'shopping'],
  ['__SHOPPING_ADMIN__', 'shopping_admin'], ['__WIKIPEDIA__', 'wikipedia'], ['__MAP__', 'map']
];
const ANY_PLACEHOLDER = /__[A-Z][A-Z_]*__/;
/** Official helpers an eval spec may call (evaluators.py imports); those needing a live site API are named apart. */
const HELPERS = ['reddit_get_post_url', 'shopping_get_latest_order_url', 'shopping_get_sku_latest_review_author', 'shopping_get_sku_latest_review_rating', 'gitlab_get_project_memeber_role', 'llm_fuzzy_match', 'llm_ua_match'] as const;
/** Pure URL rewriting; the others query the site or a language model. */
export const OFFLINE_HELPERS = new Set(['reddit_get_post_url']);
const PUBLIC_REFERENCE_HOST = /https?:\/\/(www\.)?(reddit|gitlab|onestopmarket|luma|wikipedia|openstreetmap|homepage)\.(com|org)/;

/** base_path: the path that belongs to the site's official address (README: SHOPPING_ADMIN ends in /admin, WIKIPEDIA in its landing page). */
export interface SiteEndpoint { origin: string; deployed: boolean; base_path?: string }
export type Endpoints = Record<Site, SiteEndpoint>;

/** What the executor and the model may see of one task. */
export interface PublicTask {
  benchmark: 'webarena';
  release: string;
  task_id: string;
  intent: string;
  start_urls: string[];
  sites: Site[];
  allowed_origins: string[];
}

/** What only the judge sees. */
export interface PrivateEvalTask {
  benchmark: 'webarena';
  release: string;
  task_id: string;
  /** SHA-256 of the canonical raw task before replacement (task semantics; run addresses excluded). */
  task_sha256: string;
  template: string;
  template_cluster: string;
  intent_template_id: number;
  intent: string;
  instantiation: Record<string, unknown>;
  require_login: boolean;
  storage_state: string | null;
  geolocation: unknown;
  eval: RawEval;
  eval_sha256: string;
  official_track: 'deterministic' | 'deterministic_unless_na_miss' | 'pending_versioned_rejudge' | 'needs_live_helper';
  official_notes: string[];
  /**
   * Machine-readable marks on the official column (review r8 §3.2). `reference_host_mismatch`: a reference answer names
   * a public host the harness never shows (#66: http://www.reddit.com/...), so a correct local answer scores 0. The gold
   * standard and the official score stay as they are; the business column and a sensitivity analysis without the task
   * are reported apart.
   */
  official_flags: OfficialFlag[];
}

export type OfficialFlag = 'reference_host_mismatch';

export interface DependencyRow {
  task_id: string;
  sites: Site[];
  start_path: string[];
  require_login: boolean;
  eval_types: string[];
  helper_ids: string[];
  missing_sites: Site[];
  status: 'ready' | 'missing_dependency' | 'unsupported';
  reasons: string[];
}

export interface Compiled { release: string; endpoints_sha256: string; public: PublicTask[]; privateEval: PrivateEvalTask[]; dependencies: DependencyRow[] }

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/;

/** Every site needs an endpoint (deployed or refusing), loopback http, no trailing slash, all different. */
export function checkEndpoints(endpoints: Endpoints): string[] {
  const problems: string[] = [];
  for (const site of SITES) {
    const e = endpoints[site];
    if (!e) { problems.push(`no endpoint for ${site} (a site that is not deployed gets a refusing local endpoint, never a public host)`); continue; }
    if (!LOOPBACK.test(e.origin)) problems.push(`${site}: ${JSON.stringify(e.origin)} is not a loopback http origin without a trailing slash`);
    if (e.base_path && !/^(\/[\w.:~-]+)+$/.test(e.base_path)) problems.push(`${site}: base path ${JSON.stringify(e.base_path)}`);
  }
  const origins = SITES.map(site => endpoints[site]?.origin).filter(Boolean);
  if (new Set(origins).size !== origins.length) problems.push('two sites share one endpoint');
  for (const key of Object.keys(endpoints)) if (!SITES.includes(key as Site)) problems.push(`unknown site ${key}`);
  return problems;
}

function helperIds(e: RawEval): string[] {
  const text = canonicalJson(e.program_html);
  const ids = HELPERS.filter(h => text.includes(`${h}(`));
  if (e.reference_answers?.fuzzy_match !== undefined) ids.push(e.reference_answers.fuzzy_match === 'N/A' ? 'llm_ua_match' : 'llm_fuzzy_match');
  return [...new Set(ids)].sort();
}

function officialTrack(t: RawTask, helpers: string[]): PrivateEvalTask['official_track'] {
  if (helpers.some(h => !OFFLINE_HELPERS.has(h) && !h.startsWith('llm_'))) return 'needs_live_helper';
  const fuzzy = t.eval.reference_answers?.fuzzy_match;
  if (fuzzy === 'N/A') return 'deterministic_unless_na_miss';
  if (fuzzy !== undefined) return 'pending_versioned_rejudge';
  return 'deterministic';
}

/**
 * Compiles the raw bytes for the endpoints a pool lease holds. The bytes are checked against the pinned digest here
 * again (review r8 §3.1: the compile itself fails closed, whatever the caller did). `select` limits the output to some
 * tasks (e.g. the single-site Postmill set); the dependencies of every task are still computed for the global catalogue.
 */
export function compileWebArena(rawBytes: Buffer, endpoints: Endpoints, options: { release?: string; select?: (t: RawTask) => boolean; expected_sha256?: string } = {}): Compiled {
  verifyPinned(rawBytes, options.expected_sha256 ?? RAW_MANIFEST_SHA256);
  const problems = checkEndpoints(endpoints);
  if (problems.length) throw new Error(`compileWebArena: ${problems.join('; ')}`);
  const raw = parseRawManifest(rawBytes);
  let text = rawBytes.toString('utf8');
  for (const [placeholder, site] of PLACEHOLDERS) text = text.split(placeholder).join(endpoints[site].origin + (endpoints[site].base_path ?? ''));
  const resolved = JSON.parse(text) as RawTask[];
  const release = options.release ?? WEBARENA_RELEASE;
  const out: Compiled = { release, endpoints_sha256: canonicalSha256(endpoints), public: [], privateEval: [], dependencies: [] };
  resolved.forEach((task, i) => {
    const original = raw[i];
    if (task.task_id !== original.task_id) throw new Error(`compileWebArena: task order changed at ${i}`);
    const leftover = [task.start_url, task.eval.reference_url ?? '', ...task.eval.program_html.map(p => p.url)].find(u => ANY_PLACEHOLDER.test(u));
    if (leftover) throw new Error(`compileWebArena: task ${task.task_id} keeps a placeholder after resolution: ${leftover}`);
    const id = String(task.task_id);
    const helpers = helperIds(task.eval);
    const missing = task.sites.filter(site => !endpoints[site].deployed);
    const starts = task.start_url.split(' |AND| ');
    const reasons = [
      ...missing.map(site => `site ${site} is not deployed (its endpoint refuses)`),
      ...(starts.length > 1 ? [`${starts.length} start pages (official multi-tab start); this protocol is single-tab`] : [])
    ];
    out.dependencies.push({
      task_id: id, sites: [...task.sites].sort() as Site[], start_path: original.start_url.split(' |AND| ').map(u => u.replace(ANY_PLACEHOLDER, '')),
      require_login: task.require_login, eval_types: task.eval.eval_types, helper_ids: helpers, missing_sites: missing,
      status: missing.length ? 'missing_dependency' : starts.length > 1 ? 'unsupported' : 'ready', reasons
    });
    if (options.select && !options.select(original)) return;
    const allowed = [...new Set(task.sites.filter(site => endpoints[site].deployed).map(site => endpoints[site].origin))].sort();
    out.public.push({ benchmark: 'webarena', release, task_id: id, intent: task.intent, start_urls: starts, sites: [...task.sites].sort() as Site[], allowed_origins: allowed });
    const hostMismatch = PUBLIC_REFERENCE_HOST.test(canonicalJson(original.eval.reference_answers));
    const notes = [
      ...(hostMismatch ? ['a reference answer names a public host (e.g. www.reddit.com); the harness shows local addresses, so the official string check cannot match a correct local address: recorded, the gold standard is not changed'] : []),
      ...(helpers.includes('llm_fuzzy_match') ? ['fuzzy_match: the official judge model (gpt-4-1106-preview) is retired; official score pending a versioned re-judge, never replaced silently'] : []),
      ...(helpers.includes('llm_ua_match') ? ['fuzzy_match N/A: exact "N/A" is scored deterministically; any other answer needs llm_ua_match and is pending a versioned re-judge'] : [])
    ];
    out.privateEval.push({
      benchmark: 'webarena', release, task_id: id, task_sha256: canonicalSha256(original), template: original.intent_template,
      template_cluster: templateClusterId(original.intent_template), intent_template_id: original.intent_template_id, intent: task.intent,
      instantiation: original.instantiation_dict, require_login: task.require_login, storage_state: task.storage_state, geolocation: task.geolocation,
      eval: task.eval, eval_sha256: canonicalSha256(task.eval), official_track: officialTrack(task, helpers), official_notes: notes,
      official_flags: hostMismatch ? ['reference_host_mismatch'] : []
    });
  });
  return out;
}

/** The public issue of one task for the executor (review r6 §5.1 Issue): nothing else of the compiled task. */
export function publicIssue(task: PublicTask, page_handle: string): { intent: string; startUrl: string; allowedOrigins: string[]; page_handle: string } {
  if (task.start_urls.length !== 1) throw new Error(`task ${task.task_id} has ${task.start_urls.length} start pages; this protocol is single-tab`);
  return { intent: task.intent, startUrl: task.start_urls[0], allowedOrigins: task.allowed_origins, page_handle };
}

const jsonl = (rows: unknown[]) => rows.map(r => canonicalJson(r)).join('\n') + (rows.length ? '\n' : '');

function writeRef(root: string, rel: string, text: string): Ref {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return { path: relative(root, path).replace(/\\/g, '/'), bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

/**
 * Writes the files apart (public/ for the executor, private/ for the verifier and the scheduler) and returns their
 * Refs. The dependency catalogue names eval types and helpers (review r8 §3.1), so it is private too: the executor gets
 * one task's publicIssue and nothing else, and public/ and private/ are never mounted together.
 */
export function writeCompiled(root: string, compiled: Compiled): { public: Ref; privateEval: Ref; dependencies: Ref } {
  return {
    public: writeRef(root, 'public/tasks.public.jsonl', jsonl(compiled.public)),
    privateEval: writeRef(root, 'private/tasks.eval.jsonl', jsonl(compiled.privateEval)),
    dependencies: writeRef(root, 'private/dependencies.jsonl', jsonl(compiled.dependencies))
  };
}

/** The single-site Postmill set of the review: sites exactly ["reddit"]. */
export const postmillOnly = (t: RawTask) => siteKey(t.sites) === 'reddit';
export { usesFuzzyMatch };
