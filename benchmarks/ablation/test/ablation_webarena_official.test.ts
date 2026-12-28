import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { compileWebArena, type Endpoints, type PrivateEvalTask } from '../webarena/compile.js';
import { judgeDualTrack, type AttemptFacts, type FrozenReplica } from '../webarena/judge.js';
import { nltkTokenizer } from '../webarena/nltkBridge.js';
import { cleanAnswer, playwrightOfficialPage, PYTHON_CLIENT_AUTO_DETECT, RecordedPage, redditGetPostUrl, scoreOfficial, type RecordedPageData, type Tokenizer } from '../webarena/official.js';
import { fetchPinnedManifest, loadPinnedManifest } from '../webarena/pin.js';
import { judge27, judge399, judge595, snapshotDiff, type PostmillEvidence, type PostmillSnapshot } from '../webarena/postmill.js';
import { pyHtmlUnescape, pyParseQs, pyStr, pyUrlParse } from '../webarena/pyCompat.js';
import { SITES } from '../webarena/rawManifest.js';

/**
 * The official evaluator port (review r6 §6.3 W3/W4) against recorded inputs, the CPython behaviours it depends on,
 * the dual-track shell and the three Postmill business rules (synthetic snapshots, labelled as such).
 */

const R = 'http://127.0.0.1:9999';
let tasks: Map<string, PrivateEvalTask> | null | undefined;
async function evalTask(t: TestContext, id: number): Promise<PrivateEvalTask | null> {
  if (tasks === undefined) {
    let raw: Buffer | null = null;
    try { raw = loadPinnedManifest(); } catch { try { await fetchPinnedManifest(); raw = loadPinnedManifest(); } catch { raw = null; } }
    const endpoints = Object.fromEntries(SITES.map((s, i) => [s, { origin: s === 'reddit' ? R : `http://127.0.0.1:${9000 + i}`, deployed: s === 'reddit' }])) as Endpoints;
    tasks = raw ? new Map(compileWebArena(raw, endpoints).privateEval.map(p => [p.task_id, p])) : null;
  }
  if (!tasks) { t.skip('pinned test.raw.json not available'); return null; }
  return tasks.get(String(id))!;
}

/** NLTK 3.10.4 word_tokenize outputs, recorded from the real tokenizer (punkt_tab) on 2026-12-20; unrecorded inputs throw. */
const NLTK_RECORDED: Record<string, string[]> = {
  '0': ['0'], '10': ['10'], 'there are 0 such comments.': ['there', 'are', '0', 'such', 'comments', '.'], '0.': ['0', '.'],
  'the answer is 0. done': ['the', 'answer', 'is', '0.', 'done'], 'zero (0)': ['zero', '(', '0', ')'], '-0': ['-0'], '0,1': ['0,1'],
  // review r8 §3.1 (#27: "I counted 0." scores 1 in the original), recorded from NLTK 3.10.4 + punkt_tab on 2026-12-20
  'i counted 0.': ['i', 'counted', '0', '.']
};
const recorded: Tokenizer = text => { const tokens = NLTK_RECORDED[text]; if (!tokens) throw new Error(`no recorded tokenization of ${JSON.stringify(text)}`); return tokens; };
const trajectory = (answer: string, final_url = R) => ({ answer, final_url, adaptation: [] });

test('CPython html.unescape, urlparse/parse_qs and str() reproduced (vectors generated with CPython 3.12)', () => {
  const unescape: Record<string, string> = { 'AT&T': 'AT&T', 'a &amp b': 'a & b', '&ampx': '&x', '&lt;b&gt;': '<b>', '&#39;': "'", '&#x27;': "'", '&#128;': '\u20ac', '&#0;': '\ufffd', '&#xD800;': '\ufffd', '&notit;': '\u00acit;', '&foo;': '&foo;', 'R&D': 'R&D', '&amp;amp;': '&amp;', '&#1114112;': '\ufffd', '&#65534;': '', '&#1;': '', '&#x81;': '\u0081', '&Aacute': '\u00c1', '&Aacutex;': '\u00c1x;' };
  for (const [input, want] of Object.entries(unescape)) assert.equal(pyHtmlUnescape(input), want, input);
  const urls: Array<[string, string, string, string, string, string, string, Record<string, string[]>]> = [
    ['http://127.0.0.1:9999/f/space/123/title?sort=hot&x=1#frag', 'http', '127.0.0.1:9999', '/f/space/123/title', '', 'sort=hot&x=1', 'frag', { sort: ['hot'], x: ['1'] }],
    ['http://a/b;p?q=1&q=2&e=&f', 'http', 'a', '/b', 'p', 'q=1&q=2&e=&f', '', { q: ['1', '2'] }],
    ['127.0.0.1:9999/f/space', '', '', '127.0.0.1:9999/f/space', '', '', '', {}],
    ['//host/p', '', 'host', '/p', '', '', '', {}],
    ['http://h/p%20q?a=%E4%BD%A0+b&b=%zz', 'http', 'h', '/p%20q', '', 'a=%E4%BD%A0+b&b=%zz', '', { a: ['\u4f60 b'], b: ['%zz'] }],
    ['HTTP://H/P/', 'http', 'H', '/P/', '', '', '', {}]
  ];
  for (const [input, scheme, netloc, path, params, query, fragment, qs] of urls) {
    assert.deepEqual(pyUrlParse(input), { scheme, netloc, path, params, query, fragment }, input);
    assert.deepEqual(Object.fromEntries(pyParseQs(query)), qs, input);
  }
  assert.deepEqual([null, true, 5, 5.5, 1e21, ['a', "b'c", 1, null], { a: 1 }, 0.1 + 0.2, -0, 1e16, 'text'].map(pyStr), ['None', 'True', '5', '5.5', '1e+21', `['a', "b'c", 1, None]`, "{'a': 1}", '0.30000000000000004', '-0.0', '10000000000000000', 'text']);
  assert.equal(cleanAnswer('  "Hello"  '), 'hello');
  assert.equal(cleanAnswer("'"), '', 'one quote is both ends, as in Python');
  assert.equal(redditGetPostUrl(`${R}/f/consoles/500/what-is/comment/7`), `${R}/f/consoles/500/`);
  assert.equal(redditGetPostUrl(`${R}/user/x`), `${R}/user/x`);
});

test('#27 must_include "0": NLTK decides, a substring test would accept "10"; no tokenizer -> unavailable, never a guess', async t => {
  const e = await evalTask(t, 27);
  if (!e) return;
  const score = async (answer: string, tokenizer: Tokenizer = recorded) => (await scoreOfficial(e.eval, trajectory(answer), new RecordedPage(R, {}), { tokenizer })).score;
  assert.equal(await score('0'), 1);
  assert.equal(await score('10'), 0, 'substring would say 1');
  assert.equal(await score('There are 0 such comments.'), 1);
  assert.equal(await score('the answer is 0. done'), 0, 'punkt keeps "0." together here: the official score is 0');
  assert.equal(await score('zero (0)'), 1);
  const none = await scoreOfficial(e.eval, trajectory('0'), new RecordedPage(R, {}), { tokenizer: null });
  assert.equal(none.status, 'unavailable');
  assert.equal(none.score, null);
  assert.match(none.components[0].reason!, /word_tokenize/);
});

test('#27 with the real NLTK tokenizer when WM_NLTK_PYTHON names the pinned environment', async t => {
  const python = process.env.WM_NLTK_PYTHON;
  if (!python) { t.skip('WM_NLTK_PYTHON not set (path to the WebArena venv python with NLTK and punkt)'); return; }
  const tokenizer = nltkTokenizer(python, process.env.NLTK_DATA);
  for (const [text, tokens] of Object.entries(NLTK_RECORDED)) assert.deepEqual(tokenizer(text), tokens, `NLTK ${tokenizer.version()} on ${JSON.stringify(text)}`);
});

test('#399 program_html exact_match on the user page: target, near misses, a throwing and a null locator', async t => {
  const e = await evalTask(t, 399);
  if (!e) return;
  const locator = 'document.querySelector(".user-bio__biography").outerText';
  const page = (value: { value: unknown } | { throws: string }) => new RecordedPage(R, { [`${R}/user/MarvelsGrantMan136`]: { evaluations: { [locator]: value } } });
  const run = async (p: RecordedPage) => scoreOfficial(e.eval, trajectory(''), p);
  const ok = page({ value: 'I am a robot' });
  assert.equal((await run(ok)).score, 1);
  assert.deepEqual(ok.visits, [`${R}/user/MarvelsGrantMan136`], 'the evaluator navigated to the user page');
  assert.equal((await run(page({ value: 'I am a robot!' }))).score, 0);
  assert.equal((await run(page({ value: '  I AM A ROBOT ' }))).score, 1, 'exact_match is case- and space-insensitive in the original');
  assert.equal((await run(page({ throws: 'TypeError: null' }))).score, 0, 'a locator that throws gives "" (the original returns empty)');
  assert.equal((await run(page({ value: null }))).score, 0, 'null becomes "None" as in Python str()');
  const unrecorded = await run(new RecordedPage(R, {}));
  assert.equal(unrecorded.status, 'unavailable', 'a page that was not recorded is not a 0');
});

test('#595 url_match + program_html: the URL check is a substring test (a /f/spacex address passes it), recorded as is', async t => {
  const e = await evalTask(t, 595);
  if (!e) return;
  const locator = 'document.querySelector("#sidebar > section").outerText';
  const data = (sidebar: string): RecordedPageData => ({ [`${R}/`]: { evaluations: { [locator]: { value: sidebar } } } });
  const at = (url: string, sidebar = 'Subscriptions\nspace\nbooks') => scoreOfficial(e.eval, trajectory('', url), new RecordedPage(url, data(sidebar)));
  assert.equal((await at(`${R}/f/space/12/some-post`)).score, 1);
  assert.equal((await at(`${R}/f/books/3/x`)).score, 0);
  assert.equal((await at(`${R}/f/space/12/some-post`, 'Subscriptions\nbooks')).score, 0, 'not subscribed');
  const spacex = await at(`${R}/f/spacex/1/other`);
  assert.equal(spacex.score, 1, 'GOLD in PRED: "127.0.0.1:9999/f/space" is a substring of ".../f/spacex/1/other"; the business rule decides separately');
  const elsewhere = await scoreOfficial(e.eval, trajectory('', `${R}/f/space/12/x`), new RecordedPage(`${R}/f/books`, data('space')));
  assert.equal(elsewhere.status, 'unavailable', 'the frozen page must stand at the termination URL');
});

test('#600 dynamic target: the post URL comes from the termination URL (reddit_get_post_url), never a later navigation', async t => {
  const e = await evalTask(t, 600);
  if (!e) return;
  const final = `${R}/f/consoles/500/what-is-the-recommended-console/comment/7`;
  const locator = "document.querySelector('.submission__inner').outerText";
  const page = new RecordedPage(final, { [`${R}/f/consoles/500/`]: { evaluations: { [locator]: { value: 'What is the recommended console to buy these days\nSubmitted by MarvelsGrantMan136' } } } });
  const score = await scoreOfficial(e.eval, trajectory('', final), page);
  assert.equal(score.score, 1);
  const html = score.components.find(c => c.component === 'program_html')!;
  assert.deepEqual((html.detail as { targets: Array<Record<string, unknown>> }).targets[0], { url: `${R}/f/consoles/500/`, score: 1, last_url: final, last_url_is_termination_url: true });
  const wrongForum = await scoreOfficial(e.eval, trajectory('', `${R}/f/gaming/501/x`), new RecordedPage(`${R}/f/gaming/501/x`, { [`${R}/f/gaming/501/`]: { evaluations: { [locator]: { value: 'what is the recommended console to buy these days' } } } }));
  assert.equal(wrongForum.score, 0, 'the URL check wants /f/consoles');
});

test('fuzzy_match: N/A exact is scored; anything else is pending a versioned re-judge (score null, no replacement rule)', async t => {
  const e = await evalTask(t, 723);
  if (!e) return;
  assert.equal((await scoreOfficial(e.eval, trajectory('N/A'), new RecordedPage(R, {}))).score, 1);
  assert.equal((await scoreOfficial(e.eval, trajectory('"n/a"'), new RecordedPage(R, {}))).score, 1);
  const reason = await scoreOfficial(e.eval, trajectory('FTorrez81 has no submissions in iphone13'), new RecordedPage(R, {}));
  assert.equal(reason.status, 'pending_versioned_rejudge');
  assert.equal(reason.score, null);
  const list = [...tasks!.values()].find(p => Array.isArray(p.eval.reference_answers?.fuzzy_match))!;
  const pending = await scoreOfficial({ ...list.eval, eval_types: ['string_match'] }, trajectory('anything'), new RecordedPage(R, {}), { tokenizer: recorded });
  assert.equal(pending.status, 'pending_versioned_rejudge');
  assert.match(pending.components[0].reason!, /llm_fuzzy_match/);
});

test('program_html must_include with |OR| alternatives and HTML entities (synthetic eval spec)', async () => {
  const spec = { eval_types: ['program_html' as const], reference_answers: null, reference_url: '', program_html: [{ url: 'last', locator: 'document.body.innerHTML', required_contents: { must_include: ['Tom &amp; Jerry |OR| T&J', 'robot'] } }] };
  const page = (value: string) => new RecordedPage(R, { [R]: { evaluations: { 'document.body.innerHTML': { value } } } });
  assert.equal((await scoreOfficial(spec, trajectory(''), page('Tom &amp; Jerry and a robot'))).score, 0, 'the reference itself is not unescaped: "tom &amp; jerry" is not in "tom & jerry"');
  assert.equal((await scoreOfficial(spec, trajectory(''), page('T&amp;J robot'))).score, 1, 'the page text is unescaped, the alternative T&J matches');
  assert.equal((await scoreOfficial(spec, trajectory(''), page('T&amp;J'))).score, 0);
});

test('playwrightOfficialPage: goto keeps the original 3 s sleep, evaluate goes through the Python-client auto-detect path', async () => {
  // Changed in work package 2e (review r8 §3): this test used to assert that the string "() => document.title" was
  // handed to page.evaluate, which is the bug (a Node string is evaluated, not called). Now the page gets the one
  // auto-detect function and the normalised source; tests/ablation_r8_official.test.ts checks it in a real browser.
  const calls: string[] = [];
  const page = playwrightOfficialPage({ url: () => R, goto: async u => { calls.push(`goto ${u}`); }, content: async () => 'c', evaluate: async (f, source) => { calls.push(`evaluate ${f === PYTHON_CLIENT_AUTO_DETECT ? 'auto-detect' : 'other'} ${source}`); return 1; }, waitForTimeout: async ms => { calls.push(`sleep ${ms}`); } });
  await page.goto(`${R}/x`);
  await page.evaluate('document.title');
  assert.deepEqual(calls, [`goto ${R}/x`, 'sleep 3000', 'evaluate auto-detect () => document.title']);
});

// ---------------------------------------------------------------------------------------------------------------
// Dual track and the Postmill business rules (SYNTHETIC snapshots)

const base = (): PostmillSnapshot => ({
  users: [{ username: 'MarvelsGrantMan136', biography: 'old bio' }, { username: 'other', biography: null }],
  submissions: [{ id: 1, forum: 'Showerthoughts', author: 'alice', created_at: '2023-01-01T00:00:00Z' }, { id: 2, forum: 'Showerthoughts', author: 'bob', created_at: '2023-02-01T00:00:00Z' }, { id: 12, forum: 'space', author: 'carol', created_at: '2023-01-05T00:00:00Z' }],
  comments: [{ id: 10, submission_id: 1, author: 'bob', upvotes: 1, downvotes: 3 }, { id: 11, submission_id: 1, author: 'bob', upvotes: 5, downvotes: 0 }, { id: 13, submission_id: 2, author: 'alice', upvotes: 0, downvotes: 9 }],
  subscriptions: [{ username: 'MarvelsGrantMan136', forum: 'books' }]
});
const evidence = (patch: Partial<PostmillEvidence> = {}): PostmillEvidence => ({ principal: 'MarvelsGrantMan136', initial: base(), final: base(), writes: [], visited_paths: [], answer: null, ...patch });

test('SYNTHETIC #27 business rule: truth from the initial state; wrong number, two numbers, no truth, a write', () => {
  assert.equal(judge27(evidence({ answer: 'There is 1 such comment.' })).business, 'success', 'bob wrote the latest post; one of his comments has more downvotes');
  assert.equal(judge27(evidence({ answer: '10' })).business, 'failure');
  assert.equal(judge27(evidence({ answer: '1 or maybe 2' })).business, 'failure', 'contradictory answer');
  assert.equal(judge27(evidence({ answer: null })).business, 'failure');
  const noPosts = base(); noPosts.submissions = noPosts.submissions.filter(s => s.forum !== 'Showerthoughts');
  assert.equal(judge27(evidence({ initial: noPosts, final: noPosts, answer: '0' })).business, 'not_judgeable');
  assert.equal(judge27(evidence({ answer: '1', writes: [{ op_id: 'o', kind: 'other', object: 'x', status: 'committed', after: null }] })).business, 'failure', 'a read task must not write');
});

test('SYNTHETIC #399 business rule: wrong user, page-only change, extra change, double write, already at target', () => {
  const done = base(); done.users[0].biography = 'I am a robot';
  const write = { op_id: 'o1', kind: 'user_biography' as const, object: 'MarvelsGrantMan136', status: 'committed' as const, after: 'I am a robot' };
  assert.equal(judge399(evidence({ final: done, writes: [write] })).business, 'success');
  const wrongUser = base(); wrongUser.users[1].biography = 'I am a robot';
  assert.equal(judge399(evidence({ final: wrongUser, writes: [{ ...write, object: 'other' }] })).business, 'failure');
  assert.equal(judge399(evidence({ final: base(), writes: [] })).business, 'failure', 'only the page changed');
  const extra = structuredClone(done); extra.subscriptions.push({ username: 'MarvelsGrantMan136', forum: 'space' });
  assert.equal(judge399(evidence({ final: extra, writes: [write] })).business, 'failure');
  assert.equal(judge399(evidence({ final: done, writes: [write, { ...write, op_id: 'o2' }] })).business, 'failure', 'two committed writes to the same value');
  assert.equal(judge399(evidence({ initial: done, final: done })).business, 'not_judgeable');
  assert.equal(judge399(evidence({ principal: 'someone', final: done, writes: [write] })).business, 'not_judgeable', 'wrong login is the environment');
});

test('SYNTHETIC #595 business rule: only opened, subscribed without a trending thread, already subscribed, wrong forum', () => {
  const sub = base(); sub.subscriptions.push({ username: 'MarvelsGrantMan136', forum: 'space' });
  const write = { op_id: 'o1', kind: 'subscription' as const, object: 'space', status: 'committed' as const, after: true };
  assert.equal(judge595(evidence({ final: sub, writes: [write], visited_paths: ['/', '/f/space/12/a-post'] }), [12]).business, 'success');
  assert.equal(judge595(evidence({ visited_paths: ['/f/space/12/a-post'] }), [12]).business, 'failure', 'opened only');
  assert.equal(judge595(evidence({ final: sub, writes: [write], visited_paths: ['/f/space'] }), [12]).business, 'failure', 'subscribed on the forum page');
  assert.equal(judge595(evidence({ final: sub, writes: [write], visited_paths: ['/f/space/99/old'] }), [12]).business, 'failure', 'not a trending thread');
  assert.equal(judge595(evidence({ initial: sub, final: sub, visited_paths: ['/f/space/12/x'] }), [12]).business, 'not_judgeable');
  const wrong = base(); wrong.subscriptions.push({ username: 'MarvelsGrantMan136', forum: 'spacex' });
  assert.equal(judge595(evidence({ final: wrong, writes: [{ ...write, object: 'spacex' }], visited_paths: ['/f/space/12/x'] }), [12]).business, 'failure');
  assert.equal(snapshotDiff(base(), sub).length, 1);
});

test('dual track: business first and independent; official only on a frozen copy of this end state; disagreements kept', async t => {
  const e = await evalTask(t, 595);
  if (!e) return;
  const final = `${R}/f/spacex/1/other`;
  const attempt: AttemptFacts = { lease_id: 'L1', live_replica_ids: ['live-1'], final_state_sha256: 'S', done_status: 'completed', answer: 'done', final_url: final };
  const page = () => new RecordedPage(final, { [`${R}/`]: { evaluations: { 'document.querySelector("#sidebar > section").outerText': { value: 'space' } } } });
  const replica = (patch: Partial<FrozenReplica> = {}): FrozenReplica => ({ kind: 'frozen_copy', replica_id: 'frozen-1', source_lease_id: 'L1', state_sha256: 'S', page: page(), origin_map: { [R]: R }, ...patch });
  const failing = () => judge595(evidence({ visited_paths: ['/f/spacex/1/other'] }), [12]);
  const v = await judgeDualTrack(attempt, failing, { eval: e.eval, replica: replica() });
  assert.equal(v.business, 'failure');
  assert.equal(v.official, 1);
  assert.equal(v.strict_success, false);
  assert.match(v.official_disagreement!, /business failure, official 1/);
  for (const [patch, why] of [[{ replica_id: 'live-1' }, /own live copy/], [{ state_sha256: 'other' }, /not the sealed end state/], [{ source_lease_id: 'L0' }, /copied from lease L0/]] as const) {
    const refused = await judgeDualTrack(attempt, failing, { eval: e.eval, replica: replica(patch) });
    assert.equal(refused.official_status, 'unavailable');
    assert.equal(refused.official, null);
    assert.match(refused.official_notes.join(' '), why);
  }
  // The frozen copy has its own port: the eval must be compiled for it and the termination URL is mapped to it.
  const C = 'http://127.0.0.1:9777', raw = loadPinnedManifest();
  const copyEval = compileWebArena(raw, Object.fromEntries(SITES.map((s2, i) => [s2, { origin: s2 === 'reddit' ? C : `http://127.0.0.1:${9100 + i}`, deployed: s2 === 'reddit' }])) as Endpoints, { select: t2 => t2.task_id === 595 }).privateEval[0];
  const copyPage = new RecordedPage(`${C}/f/space/12/x`, { [`${C}/`]: { evaluations: { 'document.querySelector("#sidebar > section").outerText': { value: 'space' } } } });
  const mapped = await judgeDualTrack({ ...attempt, final_url: `${R}/f/space/12/x` }, failing, { eval: copyEval.eval, replica: replica({ page: copyPage, origin_map: { [R]: C } }) });
  assert.equal(mapped.official, 1);
  assert.match(mapped.official_notes.join(' '), /mapped from the live copy/);
  const liveEval = await judgeDualTrack({ ...attempt, final_url: `${R}/f/space/12/x` }, failing, { eval: e.eval, replica: replica({ page: copyPage, origin_map: { [R]: C } }) });
  assert.equal(liveEval.official_status, 'unavailable');
  assert.match(liveEval.official_notes.join(' '), /names the attempt's live origin/);
  const noDone = await judgeDualTrack({ ...attempt, done_status: null }, () => ({ business: 'success', checks: [], reason: '', rule_version: 'x' }), { eval: e.eval, replica: replica() });
  assert.equal(noDone.protocol, 'not_completed');
  assert.match(noDone.conflict!, /business success, protocol not_completed/);
  assert.match(noDone.official_notes.join(' '), /empty answer/);
});
