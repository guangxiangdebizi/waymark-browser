import { HelperError, type LiveHelpers } from './helpers.js';
import type { RawEval } from './rawManifest.js';
import { pyHtmlUnescape, pyParseQs, pyStr, pyUrlParse } from './pyCompat.js';

/**
 * The official WebArena score as its own column (review r6 §6.3 W3/W4; decision 4). Question: what would the official
 * deterministic evaluator say about this end state? Invariants:
 * - Same rules as the original: this is a port of web-arena-x/webarena@dce04686a56253aefba7b18a4fa0937cf1dc987b
 *   evaluation_harness/evaluators.py (StringEvaluator, URLEvaluator, HTMLContentEvaluator, EvaluatorComb) and
 *   helper_functions.py reddit_get_post_url, Apache License 2.0 (see the upstream LICENSE). Changes from the original:
 *   TypeScript; the page is an interface (a recorded page in tests, a Playwright page of the frozen replica in a run);
 *   NLTK word_tokenize is an injected function; no language-model call is ever made; helpers that query a live site
 *   (shopping_*, gitlab_*) are injected (helpers.ts): on the frozen copy when it is evaluated, from the recorded trace
 *   when it is judged. The CPython behaviours it relies on are in pyCompat.ts.
 * - A path that would call a language model (fuzzy_match lists; N/A answers other than an exact "N/A") is
 *   `pending_versioned_rejudge` with score null: the retired judge model is never replaced silently, and no other rule
 *   stands in for it.
 * - What cannot be computed here (no tokenizer, no live helper, a page that was not recorded, a `last` target whose
 *   unsaved page state a rebuilt page does not have) is `unavailable` with the reason, never a guessed 0 or 1.
 * - It reads only the frozen copy and the trajectory's own last action and termination URL; it is not the business
 *   judgement (judge.ts keeps them apart).
 */

export const OFFICIAL_PORT_VERSION = 'webarena@dce0468/evaluation_harness ts-port/2';

/** How the harness's end of an attempt becomes the official last action (get_last_action, evaluators.py 47-55). */
export const LAST_ACTION_MAPPING_VERSION = 'wm-last-action/1: completed done -> stop(answer); anything else -> stop("")';

/** The trajectory's last action as the official evaluator reads it, and how it was obtained from the harness. */
export interface OfficialTrajectory {
  /** last_action["answer"]: done.answer of a completed done; '' otherwise (see adaptation). */
  answer: string;
  /** The page URL at action cutoff (termination URL). */
  final_url: string;
  /** How this trajectory differs from the official loop's (e.g. no stop action: answer ''). */
  adaptation: string[];
  /**
   * Review r8 §3.1 (get_last_action): the harness's own termination, kept as it was, next to the mapped answer, so a
   * changed mapping can be re-applied later: the done status (null: no done), the raw answer and the mapping version.
   */
  termination?: { done_status: string | null; raw_answer: string | null; mapping: string };
}

/** The page the official evaluator reads: the frozen replica's page (or a recorded one). */
export interface OfficialPage {
  url(): string;
  /** page.goto(url) followed by the official fixed 3 s sleep. A failure here is an infrastructure failure. */
  goto(url: string): Promise<void>;
  content(): Promise<string>;
  /**
   * What the original's `page.evaluate(f"() => {expression}")` returns through the Python client (review r8 §3): the
   * source `() => expression`, evaluated in the page, called because it is a function (pythonClientEvaluate below).
   */
  evaluate(expression: string): Promise<unknown>;
}

/** An error of the page itself (navigation, content), not of the evaluated end state: the original run would stop. */
export class OfficialInfrastructureError extends Error {}

/** NLTK word_tokenize of the pinned environment; null when it is not available. */
export type Tokenizer = ((text: string) => string[]) | null;

export type ComponentStatus = 'scored' | 'pending_versioned_rejudge' | 'unavailable';
export interface ComponentScore { component: string; status: ComponentStatus; score: number | null; version: string; reason: string | null; detail?: Record<string, unknown> }
/** `infrastructure`: the page failed (navigation, content, tokenizer process); kept apart from a 0 (review r8 §3.1). */
export interface OfficialScore { status: ComponentStatus; score: number | null; components: ComponentScore[]; version: string; notes: string[]; infrastructure: boolean; termination: OfficialTrajectory['termination'] | null }

/** A recording does not hold what was asked: never taken for a wrong page (not_recorded: seen by helpers.ts too). */
export class NotRecorded extends Error { readonly not_recorded = true; }
class Unavailable extends Error {}
class Pending extends Error {}

// ---------------------------------------------------------------------------------------------------------------
// StringEvaluator

/** Python str.strip() with no argument: these code points (str.isspace) and nothing else; JS trim() differs (U+001C-U+001F, U+0085, U+FEFF). */
const PY_SPACE = /^[\t\n\u000b\u000c\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\u000b\u000c\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
export const pyStrip = (s: string) => s.replace(PY_SPACE, '');
const pyLen = (s: string) => [...s].length;

/** StringEvaluator.clean_answer: strip, drop one pair of enclosing quotes, lower. */
export function cleanAnswer(answer: string): string {
  let a = pyStrip(answer);
  if (a.startsWith("'") && a.endsWith("'")) a = a.slice(1, -1);
  else if (a.startsWith('"') && a.endsWith('"')) a = a.slice(1, -1);
  return a.toLowerCase();
}

export const exactMatch = (ref: string, pred: string) => (cleanAnswer(pred) === cleanAnswer(ref) ? 1 : 0);

/** StringEvaluator.must_include; a one-character reference with tokenize=true needs NLTK word_tokenize. */
export function mustInclude(ref: string, pred: string, tokenize: boolean, tokenizer: Tokenizer): number {
  const cleanRef = cleanAnswer(ref), cleanPred = cleanAnswer(pred);
  if (tokenize && pyLen(cleanRef) === 1) {
    if (!tokenizer) throw new Unavailable(`must_include of the one-character reference ${JSON.stringify(cleanRef)} uses NLTK word_tokenize; no tokenizer is configured`);
    // Review r8 §3.1: a tokenizer process that fails is a missing resource, recorded with its message, never a 0.
    const tokens = (text: string) => { try { return tokenizer(text); } catch (err) { throw new Unavailable(`NLTK word_tokenize failed: ${String((err as Error).message ?? err).slice(0, 200)}`); } };
    if (tokens(cleanRef).length === 1) return tokens(cleanPred).includes(cleanRef) ? 1 : 0;
  }
  return cleanPred.includes(cleanRef) ? 1 : 0;
}

function scoreString(e: RawEval, answer: string, tokenizer: Tokenizer): { score: number; detail: Record<string, unknown> } {
  if (e.reference_answers === null) throw new Unavailable('string_match without reference_answers: the original raises (None has no items())');
  const pred = cleanAnswer(answer);
  let score = 1;
  const parts: Array<Record<string, unknown>> = [];
  for (const [approach, value] of Object.entries(e.reference_answers ?? {})) {
    if (approach === 'exact_match') { const s = exactMatch(value as string, pred); score *= s; parts.push({ approach, score: s }); }
    else if (approach === 'must_include') {
      const list = value as string[];
      for (const must of list) { const s = mustInclude(must, pred, list.length === 1, tokenizer); score *= s; parts.push({ approach, ref: must, score: s }); }
    } else if (approach === 'fuzzy_match') {
      if (value === 'N/A') {
        score *= exactMatch('N/A', pred);
        parts.push({ approach: 'fuzzy_match N/A exact', score });
        if (score !== 1) throw new Pending('fuzzy_match "N/A": the answer is not exactly "N/A", the official path calls llm_ua_match (retired gpt-4-1106-preview)');
      } else throw new Pending('fuzzy_match list: the official path calls llm_fuzzy_match (retired gpt-4-1106-preview)');
    } else throw new Unavailable(`unknown reference answer approach ${approach}`);
  }
  return { score, detail: { parts } };
}

// ---------------------------------------------------------------------------------------------------------------
// URLEvaluator

const cleanUrl = (url: string) => url.replace(/\/+$/, '');

function scoreUrl(e: RawEval, pageUrl: string): { score: number; detail: Record<string, unknown> } {
  // configs["eval"].get("url_note", "GOLD in PRED"): the default only for a missing key; an explicit null is None and
  // the original raises ValueError("Unknown matching rule: None") (review r8 §3.1).
  const rule = e.url_note === undefined ? 'GOLD in PRED' : e.url_note;
  if (rule !== 'GOLD in PRED') throw new Unavailable(`unknown matching rule ${rule === null ? 'None' : rule}: the original raises ValueError`);
  if (e.reference_url === null) throw new Unavailable('url_match without a reference_url: the original would fail on it');
  const pred = cleanUrl(pageUrl);
  const refs = e.reference_url.split(' |OR| ').map(cleanUrl);
  const refBases: string[] = [], refQueries = new Map<string, Set<string>>();
  for (const ref of refs) {
    const p = pyUrlParse(ref);
    refBases.push(p.netloc + p.path);
    for (const [k, values] of pyParseQs(p.query)) { const set = refQueries.get(k) ?? refQueries.set(k, new Set()).get(k)!; values.forEach(v => set.add(v)); }
  }
  const pp = pyUrlParse(pred), predBase = pp.netloc + pp.path, predQuery = pyParseQs(pp.query);
  // `ref_base_path in pred_base_paths` where pred_base_paths is one string: a substring test, as in the original.
  const base = refBases.some(r => predBase.includes(r)) ? 1 : 0;
  let query = 1;
  for (const [k, possible] of refQueries) query *= [...possible].some(v => (predQuery.get(k) ?? []).includes(v)) ? 1 : 0;
  return { score: base * query, detail: { pred, base, query } };
}

// ---------------------------------------------------------------------------------------------------------------
// HTMLContentEvaluator

/** helper_functions.reddit_get_post_url */
export function redditGetPostUrl(url: string): string {
  const p = pyUrlParse(url), tok = p.path.split('/');
  if (tok.length < 4) return url;
  if (tok[1] !== 'f') return url;
  return `${p.scheme}://${p.netloc}/f/${tok[2]}/${tok[3]}/`;
}

export interface ScoreOptions {
  tokenizer?: Tokenizer;
  /** The helpers that ask the live site; absent: they are unavailable. */
  helpers?: LiveHelpers | null;
  /**
   * How the page came to stand at the termination URL: 'live' (default), the attempt's own page; 'rebuilt', a new page
   * opened there on a frozen copy. A rebuilt page has the site's saved state but not what was typed and never saved, so
   * a target that reads "last" before any navigation of the evaluator itself is unavailable on it.
   */
  last_page?: 'live' | 'rebuilt';
}

const HELPER_CALL = /^([a-z_]+)\(((?:__page__|page|'[^'\\]*')?(?:\s*,\s*'[^'\\]*')*)\)$/;

/** eval(func) of the original for the fixed helper calls of the pinned list; anything else is never evaluated. */
async function evalFunc(expr: string, what: 'target' | 'locator', page: OfficialPage, helpers: LiveHelpers | null): Promise<string> {
  const m = HELPER_CALL.exec(expr), args = m ? [...m[2].matchAll(/'([^'\\]*)'/g)].map(a => a[1]) : [];
  if (m?.[1] === 'reddit_get_post_url' && args.length === 1) return redditGetPostUrl(args[0]);
  if (!m) throw new Unavailable(`${what} ${JSON.stringify(expr.slice(0, 60))} is not a helper call of the pinned list, or has a value a Python literal would not carry as is`);
  if (!helpers) throw new Unavailable(`${what} ${JSON.stringify(expr.slice(0, 60))} asks the live site; no site is given to this evaluation`);
  try { return await helpers.call(m[1], args, page); } catch (err) {
    if (err instanceof HelperError) throw new OfficialInfrastructureError(`${m[1]}: ${err.message}`);
    throw err;
  }
}

/** The page's own operations: a failure is the environment's (the original evaluation would stop), never a 0. */
async function pageOp<T>(what: string, op: () => Promise<T>): Promise<T> {
  try { return await op(); } catch (err) {
    if (err instanceof NotRecorded || err instanceof OfficialInfrastructureError) throw err;
    throw new OfficialInfrastructureError(`${what} failed: ${String((err as Error).message ?? err).split('\n')[0].slice(0, 200)}`);
  }
}

async function selectElement(page: OfficialPage, locator: string, prep: string[] | undefined, helpers: LiveHelpers | null): Promise<string> {
  // `if not locator.strip()`: Python's whitespace set (review r8 §3.1: a locator of only U+001C reads the whole page).
  if (!pyStrip(locator)) return pageOp('page.content()', () => page.content());
  if (locator.startsWith('document.') || locator.startsWith('[...document.')) {
    if (prep) {
      try { for (const action of prep) await page.evaluate(action); } catch (err) { if (err instanceof NotRecorded) throw err; }
    }
    try {
      const selected = pyStr(await page.evaluate(locator));
      return selected || '';
    } catch (err) {
      if (err instanceof NotRecorded) throw err;
      return ''; // "the page is wrong, return empty", as the original
    }
  }
  if (locator.startsWith('func:')) return await evalFunc(locator.split('func:')[1], 'locator', page, helpers);
  throw new Unavailable(`unknown locator ${JSON.stringify(locator.slice(0, 60))}`);
}

async function scoreHtml(e: RawEval, page: OfficialPage, finalUrl: string, options: ScoreOptions): Promise<{ score: number; detail: Record<string, unknown> }> {
  const helpers = options.helpers ?? null;
  let score = 1, navigated = false;
  const targets: Array<Record<string, unknown>> = [];
  for (const target of e.program_html) {
    let targetUrl = target.url, lastUrl: string | null = null;
    if (targetUrl.startsWith('func')) {
      if (!targetUrl.includes('func:')) throw new Unavailable(`target ${JSON.stringify(targetUrl.slice(0, 60))}: the original would fail on it`);
      lastUrl = page.url();
      targetUrl = await evalFunc(targetUrl.split('func:')[1].split('__last_url__').join(lastUrl), 'target', page, helpers);
    }
    if (targetUrl !== 'last') { await pageOp(`page.goto(${targetUrl})`, () => page.goto(targetUrl)); navigated = true; }
    else if (options.last_page === 'rebuilt' && !navigated && !/^func:shopping_/.test(target.locator)) throw new Unavailable('the target reads the attempt\'s own last page; a page rebuilt on a frozen copy does not have what was typed and never saved');
    const selected = pyHtmlUnescape(await selectElement(page, target.locator, target.prep_actions, helpers));
    let s: number;
    if (target.required_contents.exact_match !== undefined) s = exactMatch(target.required_contents.exact_match, selected);
    else if (target.required_contents.must_include !== undefined) {
      s = 1;
      for (const content of target.required_contents.must_include) s *= content.split(' |OR| ').some(c => mustInclude(c, selected, false, null) === 1) ? 1 : 0;
    } else throw new Unavailable('unknown required_contents');
    score *= s;
    targets.push({ url: targetUrl, score: s, ...(lastUrl !== null ? { last_url: lastUrl, last_url_is_termination_url: lastUrl === finalUrl } : {}) });
  }
  return { score, detail: { targets } };
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * EvaluatorComb over eval_types, in their order, on the frozen page. The page must stand at the termination URL when
 * this is called (the URL evaluator reads page.url; the HTML evaluator may navigate afterwards, as in the original).
 */
export async function scoreOfficial(e: RawEval, trajectory: OfficialTrajectory, page: OfficialPage, options: ScoreOptions = {}): Promise<OfficialScore> {
  const components: ComponentScore[] = [];
  const notes = [...trajectory.adaptation];
  const termination = trajectory.termination ?? null;
  if (cleanUrl(page.url()) !== cleanUrl(trajectory.final_url)) {
    return { status: 'unavailable', score: null, components, version: OFFICIAL_PORT_VERSION, notes: [...notes, `the page stands at ${page.url()}, not at the termination URL`], infrastructure: false, termination };
  }
  // evaluator_router builds every evaluator before any runs: an unknown type raises ValueError there, so nothing is
  // evaluated and nothing navigates (review r8 §3.1; the port used to score an unknown type as HTML).
  const unknown = (e.eval_types as string[]).filter(t => t !== 'string_match' && t !== 'url_match' && t !== 'program_html');
  if (unknown.length) return { status: 'unavailable', score: null, components, version: OFFICIAL_PORT_VERSION, notes: [...notes, `eval_type ${JSON.stringify(unknown[0])} is not supported: the original raises ValueError before evaluating`], infrastructure: false, termination };
  let infrastructure = false;
  for (const type of e.eval_types) {
    try {
      const result = type === 'string_match' ? scoreString(e, trajectory.answer, options.tokenizer ?? null)
        : type === 'url_match' ? scoreUrl(e, page.url())
        : await scoreHtml(e, page, trajectory.final_url, options);
      components.push({ component: type, status: 'scored', score: result.score, version: OFFICIAL_PORT_VERSION, reason: null, detail: result.detail });
    } catch (err) {
      if (!(err instanceof Pending || err instanceof Unavailable || err instanceof NotRecorded || err instanceof OfficialInfrastructureError)) throw err;
      const status: ComponentStatus = err instanceof Pending ? 'pending_versioned_rejudge' : 'unavailable';
      components.push({ component: type, status, score: null, version: OFFICIAL_PORT_VERSION, reason: (err as Error).message });
      // The original evaluation stops at a failing page operation: nothing after it runs (no further navigation).
      if (err instanceof OfficialInfrastructureError) { infrastructure = true; notes.push(`infrastructure: ${err.message}`); break; }
    }
  }
  const status: ComponentStatus = infrastructure || components.some(c => c.status === 'unavailable') ? 'unavailable' : components.some(c => c.status === 'pending_versioned_rejudge') ? 'pending_versioned_rejudge' : 'scored';
  return { status, score: status === 'scored' ? components.reduce((p, c) => p * (c.score as number), 1) : null, components, version: OFFICIAL_PORT_VERSION, notes, infrastructure, termination };
}

/** A recorded page for tests and replays: per URL, its content and the value (or a thrown error) of each expression. */
export interface RecordedPageData { [url: string]: { content?: string; evaluations?: Record<string, { value: unknown } | { throws: string }> } }

export class RecordedPage implements OfficialPage {
  readonly visits: string[] = [];
  private current: string;
  constructor(start: string, private readonly data: RecordedPageData) { this.current = start; }
  url() { return this.current; }
  async goto(url: string) { this.visits.push(url); this.current = url; }
  private page() { const p = this.data[this.current]; if (!p) throw new NotRecorded(`no recording for ${this.current}`); return p; }
  async content() { const c = this.page().content; if (c === undefined) throw new NotRecorded(`no content recorded for ${this.current}`); return c; }
  async evaluate(expression: string) {
    const r = this.page().evaluations?.[expression];
    if (!r) throw new NotRecorded(`no recording of ${expression} at ${this.current}`);
    if ('throws' in r) throw new Error(r.throws);
    return r.value;
  }
}

/** The structural part of a Playwright Page the official evaluator uses (the replica's page on the Docker machine). */
export interface PlaywrightPageLike {
  url(): string;
  goto(url: string): Promise<unknown>;
  content(): Promise<string>;
  evaluate(pageFunction: (source: string) => unknown, arg: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// The one JS-evaluation path (review r8 §3)

/**
 * The source the original's `page.evaluate(f"() => {expression}")` hands to the page through the Python client
 * (playwright-python 1.32.1 sends `expression` and no `isFunction`), after the server's normalisation
 * (playwright-core 1.32.1 javascript.ts normalizeEvaluationExpression with isFunction undefined: trim; a source that
 * starts with `function` is wrapped in parentheses).
 */
export function pythonClientSource(expression: string): string {
  const source = `() => ${expression}`.trim();
  return /^(async)?\s*function(\s|\()/.test(source) ? `(${source})` : source;
}

/**
 * Runs in the page: utilityScript.evaluate with isFunction undefined ("auto detect", playwright-core 1.32.1
 * injected/utilityScript.ts): the source is evaluated by indirect eval in the global scope, and a function result is
 * called with the parameters the client serialised (Python's arg=None arrives as null). The Node client cannot send
 * isFunction undefined: a string goes as isFunction=false, so `() => expr` came back as an uncalled function
 * (serialised as undefined, str() "None") and a prep action never ran. Every locator and every prep action of the
 * port goes through this function and nothing else.
 */
export const PYTHON_CLIENT_AUTO_DETECT = (source: string): unknown => {
  const value = globalThis.eval(source) as unknown;
  return typeof value === 'function' ? (value as (arg: null) => unknown)(null) : value;
};

/** page.evaluate as the official evaluator's Python client does it, on a Playwright page. */
export function pythonClientEvaluate(page: Pick<PlaywrightPageLike, 'evaluate'>, expression: string): Promise<unknown> {
  return page.evaluate(PYTHON_CLIENT_AUTO_DETECT, pythonClientSource(expression));
}

/** Adapts a Playwright page: goto then the original's fixed 3 s sleep; evaluate through pythonClientEvaluate. */
export function playwrightOfficialPage(page: PlaywrightPageLike, sleepMs = 3000): OfficialPage {
  return {
    url: () => page.url(),
    goto: async url => { await page.goto(url); await page.waitForTimeout(sleepMs); },
    content: () => page.content(),
    evaluate: expression => pythonClientEvaluate(page, expression)
  };
}
