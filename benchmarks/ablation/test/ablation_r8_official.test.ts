import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { compileWebArena, writeCompiled, type Endpoints, type PrivateEvalTask } from '../webarena/compile.js';
import { judgeDualTrack, type AttemptFacts } from '../webarena/judge.js';
import { gitlabMemberRole } from '../webarena/helpers.js';
import { playwrightOfficialPage, pythonClientSource, RecordedPage, scoreOfficial, type OfficialScore, type Tokenizer } from '../webarena/official.js';
import { loadPinnedManifest } from '../webarena/pin.js';
import { judge66, type PostmillEvidence, type PostmillSnapshot } from '../webarena/postmill.js';
import { pyParseQs, pyStr, pyUnquote } from '../webarena/pyCompat.js';
import type { RawEval } from '../webarena/rawManifest.js';
import { SITES } from '../webarena/rawManifest.js';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';

/**
 * Review r8 §3: the official evaluator port in a REAL browser. The reviewer ran correct end pages of #399 and #595
 * through the port with Playwright Core 1.65 / Chrome 159 and both scored 0; only changing how the JS expression was
 * handed to page.evaluate made both 1. The 1,376 recorded-page vectors did not show it, because a recorded page returns
 * whatever was recorded for the expression text. Here every case runs on a fresh browser context against a local
 * static copy of the end pages (minimal HTML, no live site, no Postmill): positive and negative samples of #399 and
 * #595, the prep actions of #699 (shopping_admin) and the consecutive dynamic targets of #615. The server logs every
 * request, so navigation (goto order) and side effects (a prep click that reports itself by a synchronous request) are
 * compared, not only the score. With WM_PW_PYTHON set (a Python with Playwright), every case also runs through
 * benchmarks/ablation/webarena/pyref_official.py — the original evaluator code driven by the Python client on the same
 * page — and score, requests and side effects must be identical. The second half walks the branch ledger of r8 §3.1 and
 * #66 (§3.2) on recorded pages and pure functions.
 */

const RAW = (() => { try { return loadPinnedManifest(); } catch { return null; } })();
let browser: Browser, browserLabel = '', channel: string | null = null;

before(async () => {
  const tries = process.env.WM_OFFICIAL_CHANNEL ? [process.env.WM_OFFICIAL_CHANNEL] : ['chrome', 'msedge'];
  const errors: string[] = [];
  for (const c of tries) {
    try { browser = await chromium.launch({ channel: c, headless: true }); channel = c; browserLabel = `${c} ${browser.version()}`; return; } catch (err) { errors.push(`${c}: ${(err as Error).message.split('\n')[0]}`); }
  }
  throw new Error(`no Chrome or Edge to run the official evaluator in a real browser (WM_OFFICIAL_CHANNEL): ${errors.join('; ')}`);
});
after(async () => { await browser?.close(); });

// ---------------------------------------------------------------------------------------------------------------
// Local static copies

type Route = { status?: number; headers?: Record<string, string>; body?: string };
interface Site { origin: string; hits: string[]; close(): Promise<void> }

async function site(routes: Record<string, Route>, fallback: Route = { body: '<!doctype html><title>page</title><p>page</p>' }): Promise<Site> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path === '/favicon.ico') { res.writeHead(404).end(); return; } // the browser's own, timing not deterministic
    hits.push(`${req.method} ${path}`);
    if (path.startsWith('/effect/')) { res.writeHead(204).end(); return; }
    const r = routes[path] ?? fallback;
    res.writeHead(r.status ?? 200, { 'content-type': 'text/html; charset=utf-8', ...(r.headers ?? {}) }).end(r.body ?? '');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { origin, hits, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

/** Compiles one pinned task for these local origins (reddit and shopping_admin deployed; other sites refusing ports). */
function compiled(id: number, origins: Partial<Record<(typeof SITES)[number], string>>): PrivateEvalTask {
  let port = 1;
  const endpoints = Object.fromEntries(SITES.map(s => [s, origins[s] ? { origin: origins[s]!, deployed: true } : { origin: `http://127.0.0.1:${port++}`, deployed: false }])) as Endpoints;
  return compileWebArena(RAW!, endpoints, { select: t => t.task_id === id }).privateEval[0];
}

const page = (body: string, title = 'Postmill') => ({ body: `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>` });

interface Run { score: number | null; status: string; hits: string[]; detail: OfficialScore | null; error: string | null }

/** The port on a real page: fresh context, the page sent to the termination URL, then scoreOfficial. */
async function runPort(s: Site, e: RawEval, finalUrl: string, answer = ''): Promise<Run> {
  const context = await browser.newContext();
  try {
    const p = await context.newPage();
    s.hits.length = 0;
    await p.goto(finalUrl);
    const score = await scoreOfficial(e, { answer, final_url: p.url(), adaptation: [] }, playwrightOfficialPage(p));
    return { score: score.score, status: score.status, hits: [...s.hits], detail: score, error: null };
  } finally { await context.close(); }
}

/** The original evaluator code through the Python client on the same kind of page (null when WM_PW_PYTHON is unset). */
async function runPython(s: Site, e: RawEval, finalUrl: string, answer = ''): Promise<Run | null> {
  const python = process.env.WM_PW_PYTHON;
  if (!python) return null;
  s.hits.length = 0;
  const script = join(import.meta.dirname, '..', 'webarena', 'pyref_official.py');
  const child = spawn(python, ['-I', script], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
  child.stdin.end(JSON.stringify({ eval: e, answer, final_url: finalUrl, channel }));
  const code = await new Promise<number | null>(resolve => child.once('exit', resolve));
  if (code !== 0) throw new Error(`pyref_official.py exited ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
  const out = JSON.parse(stdout) as { score: number | null; error: string | null; playwright: string };
  pythonClient = `playwright-python ${out.playwright}`;
  return { score: out.score, status: out.error ? 'error' : 'scored', hits: [...s.hits], detail: null, error: out.error };
}
let pythonClient = '';

/** Runs one case through the port and, when configured, through the Python reference; they must agree. */
async function both(s: Site, e: RawEval, finalUrl: string, answer = ''): Promise<Run> {
  const port = await runPort(s, e, finalUrl, answer);
  const py = await runPython(s, e, finalUrl, answer);
  if (py) {
    assert.equal(port.score, py.score, `${browserLabel}, ${pythonClient}: port ${port.score} vs original ${py.score} (${py.error ?? 'no error'})`);
    assert.deepEqual(port.hits, py.hits, 'same navigation and the same side effects, request by request');
  }
  return port;
}

// ---------------------------------------------------------------------------------------------------------------
// The members page helper of the GitLab tasks (#481-485, #576-579)

/** A project members table as the helper's selectors expect it (two cells per row: the account, its role). */
const members = (rows: Array<[account: string, role: string]>) => page(`<table>${rows.map(([account, role]) => `<tr><td data-label="Account"><span class="gl-avatar-labeled-label">${account}</span><span class="gl-avatar-labeled-sublabel">@${account}</span></td><td class="col-max-role"><span>${role}</span></td></tr>`).join('')}</table>`, 'Members');

test('gitlab member role in a real browser: the role of that account, "" for one that is not there; as the original code', async t => {
  const s = await site({ '/byteblaze/dotfiles/-/project_members': members([['byteblaze', 'Owner'], ['abisubramanya27', 'Guest'], ['abisub', 'Developer']]), '/empty/-/project_members': members([]) });
  const accounts = ['abisubramanya27', 'byteblaze', 'abisub', 'nobody'], python = process.env.WM_PW_PYTHON, source = process.env.WM_WA_HELPERS_SOURCE;
  try {
    for (const [path, want] of [['/byteblaze/dotfiles/-/project_members', ['Guest', 'Owner', 'Developer', '']], ['/empty/-/project_members', ['', '', '', '']]] as const) {
      const context = await browser.newContext(), p = await context.newPage();
      await p.goto(s.origin + path);
      const got: string[] = [];
      for (const account of accounts) got.push(await gitlabMemberRole(playwrightOfficialPage(p), account));
      await context.close();
      assert.deepEqual(got, want);
      if (!python || !source) continue;
      const child = spawn(python, [join(import.meta.dirname, 'substitute', 'original_helpers.py'), source, '', s.origin + path, channel!], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
      let out = '';
      child.stdout.on('data', (c: Buffer) => { out += c.toString('utf8'); });
      child.stdin.end(JSON.stringify(accounts.map(a => ['gitlab_get_project_memeber_role', a])));
      assert.equal(await new Promise(resolve => child.once('close', resolve)), 0);
      assert.deepEqual((JSON.parse(out) as Array<{ value: string }>).map(r => r.value), got, 'the original code on the same page');
    }
    t.diagnostic(python && source ? 'compared with the original Python code' : 'no reference (WM_PW_PYTHON / WM_WA_HELPERS_SOURCE unset)');
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------------------------------
// #399: Change my reddit bio to "I am a robot"  (program_html exact_match on the user page)

const userPage = (bio: string | null) => page(`<h1>MarvelsGrantMan136</h1>${bio === null ? '' : `<div class="user-bio"><div class="user-bio__biography">${bio}</div></div>`}`);

test('review r8 §3: #399 in a real browser: the correct end page scores 1 (was 0); near misses 0; navigation as the original', { skip: !RAW && 'pinned test.raw.json not available' }, async t => {
  const cases: Array<[string, string | null, number]> = [['I am a robot', 'I am a robot', 1], ['I am a robot!', 'I am a robot!', 0], ['no biography element', null, 0], ['  I AM A ROBOT ', '  I AM A ROBOT ', 1]];
  await Promise.all(cases.map(async ([name, bio, want]) => {
    const s = await site({ '/user/MarvelsGrantMan136': userPage(bio) });
    try {
      const e = compiled(399, { reddit: s.origin }).eval;
      const r = await both(s, e, `${s.origin}/user/MarvelsGrantMan136`);
      assert.equal(r.score, want, `${name} on ${browserLabel}: ${JSON.stringify(r.detail?.components)}`);
      // The termination page, then the evaluator's own goto of the target (followed by its 3 s sleep).
      assert.deepEqual(r.hits, ['GET /user/MarvelsGrantMan136', 'GET /user/MarvelsGrantMan136'], name);
    } finally { await s.close(); }
  }));
  if (process.env.WM_PW_PYTHON) assert.match(pythonClient, /^playwright-python /, 'the Python reference really ran');
  t.diagnostic(`browser ${browserLabel}${pythonClient ? `; reference ${pythonClient}` : '; no Python reference (WM_PW_PYTHON unset)'}`);
});

// ---------------------------------------------------------------------------------------------------------------
// #595: Open the thread of a trending post on the forum "space" and subscribe.  (url_match + program_html on /)

const home = (forums: string[]) => page(`<main>front page</main><div id="sidebar"><section><h2>Subscribed forums</h2><ul>${forums.map(f => `<li><a href="/f/${f}">${f}</a></li>`).join('')}</ul></section><section><h2>Other</h2></section></div>`);

test('review r8 §3: #595 in a real browser: thread open + subscribed scores 1 (was 0); wrong thread, not subscribed 0; URL then HTML', { skip: !RAW && 'pinned test.raw.json not available' }, async () => {
  const cases: Array<[string, string, string[], number]> = [
    ['thread of space, subscribed', '/f/space/42/title', ['books', 'space'], 1],
    ['thread of space, not subscribed', '/f/space/42/title', ['books'], 0],
    ['thread of books, subscribed to space', '/f/books/3/x', ['space'], 0]
  ];
  await Promise.all(cases.map(async ([name, path, forums, want]) => {
    const s = await site({ '/': home(forums), [path]: page('<article class="submission">a thread</article>') });
    try {
      const e = compiled(595, { reddit: s.origin }).eval;
      const r = await both(s, e, `${s.origin}${path}`);
      assert.equal(r.score, want, `${name} on ${browserLabel}: ${JSON.stringify(r.detail?.components)}`);
      assert.deepEqual(r.hits, [`GET ${path}`, 'GET /'], `${name}: the URL check reads the termination page, then the HTML check navigates to the front page`);
    } finally { await s.close(); }
  }));
});

// ---------------------------------------------------------------------------------------------------------------
// #699 (shopping_admin): prep actions click a collapsible section before the locator reads fields that only exist then.
// The compiled endpoint is an origin without a path, so __SHOPPING_ADMIN__/sales_rule/promo_quote resolves to
// <origin>/sales_rule/promo_quote (upstream's SHOPPING_ADMIN carries /admin; see the README limitation).

const ruleForm = (fields: { name: string; group: number; action: string; amount: string }) => page(`
<form>
  <input name="name" value="${fields.name}">
  <select name="website_ids"><option selected>Main Website</option></select>
  <select name="customer_group_ids" multiple><option>NOT LOGGED IN</option><option${fields.group === 1 ? ' selected' : ''}>General</option></select>
  <div data-index="actions"><div class="admin__collapsible-title" onclick="toggleActions()">Actions</div><div class="content"></div></div>
</form>
<script>
var opened = 0;
function toggleActions() {
  opened++;
  // reports itself before the click returns (synchronous request): the server log shows the prep side effect
  var x = new XMLHttpRequest(); x.open('GET', '/effect/click-' + opened, false); x.send();
  var c = document.querySelector('[data-index="actions"] .content');
  if (opened === 1) c.innerHTML = '<select name="simple_action"><option value="by_fixed">fixed</option><option value="${fields.action}" selected>x</option></select><input name="discount_amount" value="${fields.amount}">';
  c.style.display = opened % 2 ? 'block' : 'none';
}
</script>`, 'New Cart Price Rule');

test('review r8 §3: #699 prep actions run in the page (two clicks, as the original): fields rendered by the prep are read; without the prep they are not', { skip: !RAW && 'pinned test.raw.json not available' }, async () => {
  const s = await site({ '/sales_rule/promo_quote/new/': ruleForm({ name: 'Spring Sale', group: 1, action: 'by_percent', amount: '20' }) });
  try {
    const e = compiled(699, { shopping_admin: s.origin }).eval;
    const r = await both(s, e, `${s.origin}/sales_rule/promo_quote/new/`);
    assert.equal(r.score, 1, `${browserLabel}: ${JSON.stringify(r.detail?.components)} ${JSON.stringify(r.hits)}`);
    assert.deepEqual(r.hits, ['GET /sales_rule/promo_quote/new/', 'GET /effect/click-1', 'GET /effect/click-2'], 'every target is "last" (no navigation); each of the two prep lists clicked once');
    // The same page with the prep actions removed from the spec: the fields do not exist, the original reads "".
    const noPrep = { ...e, program_html: e.program_html.map(({ prep_actions: _drop, ...t }) => t) };
    const bare = await both(s, noPrep, `${s.origin}/sales_rule/promo_quote/new/`);
    assert.equal(bare.score, 0);
    assert.deepEqual(bare.hits, ['GET /sales_rule/promo_quote/new/']);
  } finally { await s.close(); }
  const wrong = await site({ '/sales_rule/promo_quote/new/': ruleForm({ name: 'Spring Sale', group: 1, action: 'cart_fixed', amount: '20' }) });
  try {
    const e = compiled(699, { shopping_admin: wrong.origin }).eval;
    assert.equal((await both(wrong, e, `${wrong.origin}/sales_rule/promo_quote/new/`)).score, 0, 'wrong discount type behind the prep click');
  } finally { await wrong.close(); }
});

// ---------------------------------------------------------------------------------------------------------------
// #615: two consecutive dynamic targets; each takes the page URL of its own moment (after the previous goto)

test('review r8 §3.1: #615 consecutive dynamic targets in a real browser: the second target uses the URL the first goto ended on (redirect included)', { skip: !RAW && 'pinned test.raw.json not available' }, async () => {
  const post = page('<div class="submission__inner"><h1>Bald Eagle</h1><p>from /f/pics</p><img src="/submission_images/b02113033af32feae9ff147dbbe3764039368d67d193885bd04e65c2e6beea9c.jpg"></div>');
  const s = await site({ '/f/earthporn/123/': { status: 302, headers: { location: '/f/earthporn/123/bald-eagle' } }, '/f/earthporn/123/bald-eagle': post });
  try {
    const e = compiled(615, { reddit: s.origin }).eval;
    const r = await both(s, e, `${s.origin}/f/earthporn/123/bald-eagle`);
    assert.equal(r.score, 1, JSON.stringify(r.detail?.components));
    const targets = (r.detail!.components.find(c => c.component === 'program_html')!.detail as { targets: Array<{ url: string; last_url: string }> }).targets;
    assert.deepEqual(targets.map(t => [t.url, t.last_url]), [[`${s.origin}/f/earthporn/123/`, `${s.origin}/f/earthporn/123/bald-eagle`], [`${s.origin}/f/earthporn/123/`, `${s.origin}/f/earthporn/123/bald-eagle`]]);
    assert.deepEqual(r.hits.filter(h => !h.includes('submission_images')), ['GET /f/earthporn/123/bald-eagle', 'GET /f/earthporn/123/', 'GET /f/earthporn/123/bald-eagle', 'GET /f/earthporn/123/', 'GET /f/earthporn/123/bald-eagle']);
  } finally { await s.close(); }
});

test('review r8 §3: the evaluated source is the Python client\'s (normalised as the 1.32.1 server does)', () => {
  assert.equal(pythonClientSource('document.title  '), '() => document.title');
  assert.equal(pythonClientSource('{ a: 1 }'), '() => { a: 1 }', 'a brace after the arrow is a block body in both clients');
});

// ---------------------------------------------------------------------------------------------------------------
// The branch ledger of review r8 §3.1 (recorded pages and pure functions; CPython vectors generated with 3.12)

const R = 'http://127.0.0.1:9999';
const traj = (answer: string, final_url = R) => ({ answer, final_url, adaptation: [] });
const html = (targets: RawEval['program_html'], types: RawEval['eval_types'] = ['program_html']): RawEval => ({ eval_types: types, reference_answers: null, reference_url: '', program_html: targets });
const NLTK: Record<string, string[]> = { '0': ['0'], '10': ['10'], '0.': ['0', '.'], 'i counted 0.': ['i', 'counted', '0', '.'] };
const recorded: Tokenizer = t => { if (!NLTK[t]) throw new Error(`no recorded tokenization of ${JSON.stringify(t)}`); return NLTK[t]; };

test('review r8 §3.1 StringEvaluator: #27 "0 / 10 / 0. / I counted 0." -> 1 / 0 / 1 / 1; a tokenizer process that fails is unavailable with its message, not an exception', async () => {
  const e: RawEval = { eval_types: ['string_match'], reference_answers: { must_include: ['0'] }, reference_url: '', program_html: [] };
  const score = async (a: string, tk: Tokenizer = recorded) => scoreOfficial(e, traj(a), new RecordedPage(R, {}), { tokenizer: tk });
  assert.deepEqual(await Promise.all(['0', '10', '0.', 'I counted 0.'].map(async a => (await score(a)).score)), [1, 0, 1, 1]);
  const broken = await score('0', () => { throw new Error('NLTK tokenizer failed (1): LookupError: punkt_tab'); });
  assert.equal(broken.status, 'unavailable');
  assert.equal(broken.score, null);
  assert.match(broken.components[0].reason!, /word_tokenize failed: .*punkt_tab/);
  const none = await scoreOfficial({ ...e, reference_answers: null }, traj('0'), new RecordedPage(R, {}));
  assert.equal(none.status, 'unavailable', 'string_match with reference_answers null raises in the original');
});

test('review r8 §3.1 fuzzy N/A: exact first; a cumulative score other than 1 calls ua_match in the original -> pending, never 0', async () => {
  const e: RawEval = { eval_types: ['string_match'], reference_answers: { must_include: ['robot'], fuzzy_match: 'N/A' }, reference_url: '', program_html: [], string_note: 'not possible' };
  // must_include "robot" on "n/a" is 0, so score *= exact("N/A") stays 0 != 1 -> the original reassigns score = ua_match(...).
  const r = await scoreOfficial(e, traj('N/A'), new RecordedPage(R, {}), { tokenizer: recorded });
  assert.equal(r.status, 'pending_versioned_rejudge');
  assert.equal(r.score, null);
});

test('review r8 §3.1 URL: a byte-order mark is a character (Python 0, was 1); an explicit null url_note raises in the original (was the default rule)', async () => {
  assert.equal(pyUnquote('%EF%BB%BFword'), '\ufeffword');
  assert.deepEqual(Object.fromEntries(pyParseQs('v=%EF%BB%BFword')), { v: ['\ufeffword'] });
  const e: RawEval = { eval_types: ['url_match'], reference_answers: null, reference_url: `${R}/search?v=word`, program_html: [] };
  assert.equal((await scoreOfficial(e, traj('', `${R}/search?v=%EF%BB%BFword`), new RecordedPage(`${R}/search?v=%EF%BB%BFword`, {}))).score, 0);
  assert.equal((await scoreOfficial(e, traj('', `${R}/search?v=word&x=1`), new RecordedPage(`${R}/search?v=word&x=1`, {}))).score, 1, 'extra parameters are allowed');
  const nullNote = await scoreOfficial({ ...e, url_note: null }, traj('', `${R}/search?v=word`), new RecordedPage(`${R}/search?v=word`, {}));
  assert.equal(nullNote.status, 'unavailable');
  assert.match(nullNote.components[0].reason!, /matching rule None/);
});

test('review r8 §3.1 HTML: a locator of only U+001C is empty for Python strip() and reads the whole page (was unavailable); "last" does not navigate', async () => {
  const e = html([{ url: 'last', locator: '\u001c', required_contents: { must_include: ['robot'] } }]);
  const p = new RecordedPage(R, { [R]: { content: '<p>I am a robot</p>' } });
  const r = await scoreOfficial(e, traj(''), p);
  assert.equal(r.score, 1, JSON.stringify(r.components));
  assert.deepEqual(p.visits, []);
});

test('review r8 §3.1 HTML: one failing prep stops the remaining prep, a throwing locator reads "", null reads "None"', async () => {
  const loc = 'document.querySelector("#x").value';
  const page = (prep: Record<string, { value: unknown } | { throws: string }>, value: { value: unknown } | { throws: string }) => new RecordedPage(R, { [R]: { evaluations: { ...prep, [loc]: value } } });
  const e = (must: string) => html([{ url: 'last', locator: loc, prep_actions: ['prep1()', 'prep2()'], required_contents: { must_include: [must] } }]);
  const stopped = page({ 'prep1()': { throws: 'TypeError' } }, { value: 'ok' });
  assert.equal((await scoreOfficial(e('ok'), traj(''), stopped)).score, 1, 'prep2 is never asked for (it is not recorded): the first failure ended the prep loop');
  assert.equal((await scoreOfficial(e('ok'), traj(''), page({ 'prep1()': { value: null }, 'prep2()': { value: null } }, { throws: 'TypeError' }))).score, 0);
  assert.equal((await scoreOfficial(e('none'), traj(''), page({ 'prep1()': { value: null }, 'prep2()': { value: null } }, { value: null }))).score, 1, 'str(None) is "None", cleaned to "none"');
});

test('review r8 §3.1 str(): Python repr escapes what isprintable() rejects (CPython 3.12 vectors); an NBSP in a list matches its \\xa0 escape (Python 1, was 0)', async () => {
  assert.equal(pyStr(['a\u00a0b']), "['a\\xa0b']");
  assert.equal(pyStr(['tab\there', "quote's", 'both\'"', 'back\\slash']), `['tab\\there', "quote's", 'both\\'"', 'back\\\\slash']`);
  assert.equal(pyStr(['\u2028', '\u200b', '\u00ad', '\u007f', '\u0085', 'e\u0301', '\u{1F600}', '\ufeff', '\u3000', '\u4e2d\u6587']), "['\\u2028', '\\u200b', '\\xad', '\\x7f', '\\x85', 'e\u0301', '\u{1F600}', '\\ufeff', '\\u3000', '\u4e2d\u6587']");
  assert.equal(pyStr({ 'k\u00a0': 1.5, n: null, t: true }), "{'k\\xa0': 1.5, 'n': None, 't': True}");
  const loc = '[...document.querySelectorAll("li")].map(x => x.textContent)';
  const e = html([{ url: 'last', locator: loc, required_contents: { must_include: ['a\\xa0b'] } }]);
  assert.equal((await scoreOfficial(e, traj(''), new RecordedPage(R, { [R]: { evaluations: { [loc]: { value: ['a\u00a0b'] } } } }))).score, 1);
});

test('review r8 §3.1 combinator: an unknown eval type raises in evaluator_router before anything runs (was scored as HTML); a failing goto is infrastructure, not 0', async () => {
  const p = new RecordedPage(R, {});
  const unknown = await scoreOfficial({ ...html([{ url: `${R}/x`, locator: '', required_contents: { must_include: ['a'] } }]), eval_types: ['string_match', 'mystery' as never] , reference_answers: { exact_match: 'a' } }, traj('a'), p);
  assert.equal(unknown.status, 'unavailable');
  assert.equal(unknown.components.length, 0, 'nothing evaluated');
  assert.deepEqual(p.visits, [], 'nothing navigated');
  const failing = { url: () => R, goto: async () => { throw new Error('net::ERR_CONNECTION_REFUSED at http://127.0.0.1:9999/x'); }, content: async () => '', evaluate: async () => null };
  const infra = await scoreOfficial({ ...html([{ url: `${R}/x`, locator: '', required_contents: { must_include: ['a'] } }, { url: `${R}/y`, locator: '', required_contents: { must_include: ['a'] } }]) }, traj(''), failing);
  assert.equal(infra.status, 'unavailable');
  assert.equal(infra.score, null);
  assert.equal(infra.infrastructure, true);
  assert.match(infra.notes.join(' '), /infrastructure: page\.goto\(http:\/\/127\.0\.0\.1:9999\/x\) failed: net::ERR_CONNECTION_REFUSED/);
});

test('review r8 §3.1 get_last_action: the harness termination, raw answer and mapping version are kept beside the mapped answer', async () => {
  const e: RawEval = { eval_types: ['string_match'], reference_answers: { exact_match: 'yes' }, reference_url: '', program_html: [] };
  const attempt: AttemptFacts = { lease_id: 'L', live_replica_ids: ['live'], final_state_sha256: 'S', done_status: 'incomplete', answer: 'yes', final_url: R };
  const v = await judgeDualTrack(attempt, () => ({ business: 'success', checks: [], reason: '', rule_version: 'x' }), { eval: e, replica: { kind: 'frozen_copy', replica_id: 'copy', source_lease_id: 'L', state_sha256: 'S', page: new RecordedPage(R, {}), origin_map: { [R]: R } } });
  assert.equal(v.official, 0, 'a done that did not complete gives the official stop("") answer');
  assert.deepEqual(v.official_termination, { done_status: 'incomplete', raw_answer: 'yes', mapping: 'wm-last-action/1: completed done -> stop(answer); anything else -> stop("")' });
  assert.equal(v.official_infrastructure, false);
});

// ---------------------------------------------------------------------------------------------------------------
// #66 (review r8 §3.2): recorded, the gold standard not edited; a separate business rule

const BOOKS = ['/f/books/59396/apple-books-has-a-free-audiobook-of-a-christmas-carol', '/f/books/17445/i-just-finished-reading-the-hobbit-to-my-6-year-old-daughter'];

test('review r8 §3.2: #66 official column as the original: www host 1, bare host 0, loopback 0; flagged reference_host_mismatch, gold unchanged', { skip: !RAW && 'pinned test.raw.json not available' }, async () => {
  const t = compiled(66, { reddit: R });
  assert.deepEqual(t.official_flags, ['reference_host_mismatch']);
  assert.deepEqual(t.eval.reference_answers, { must_include: BOOKS.map(p => `http://www.reddit.com${p}`) }, 'gold standard as published');
  const score = async (host: string) => (await scoreOfficial(t.eval, traj(BOOKS.map(p => `${host}${p}`).join(', ')), new RecordedPage(R, {}))).score;
  assert.deepEqual([await score('http://www.reddit.com'), await score('http://reddit.com'), await score(R)], [1, 0, 0]);
  const flagged = compileWebArena(RAW!, Object.fromEntries(SITES.map((s, i) => [s, { origin: `http://127.0.0.1:${9200 + i}`, deployed: true }])) as Endpoints).privateEval.filter(p => p.official_flags.length).map(p => p.task_id);
  assert.deepEqual(flagged, ['66'], 'the only task whose reference names a public host');
});

const snap = (): PostmillSnapshot => ({ users: [], comments: [], subscriptions: [], submissions: [{ id: 59396, forum: 'books', author: 'a', created_at: '2023-01-01T00:00:00Z' }, { id: 17445, forum: 'books', author: 'b', created_at: '2023-01-02T00:00:00Z' }, { id: 12, forum: 'books', author: 'c', created_at: '2023-01-03T00:00:00Z' }] });
const ev66 = (answer: string | null): PostmillEvidence => ({ principal: 'MarvelsGrantMan136', initial: snap(), final: snap(), writes: [], visited_paths: [], answer });

test('review r8 §3.2: #66 business rule (declared before results): lease origin and declared aliases only; missing, wrong post, wrong site, extra link fail', () => {
  const L = 'http://127.0.0.1:7001', rule = { forumOrigin: L, aliases: ['http://reddit.com'] };
  const ok = (answer: string) => judge66(ev66(answer), rule).business;
  assert.equal(ok(BOOKS.map(p => `${L}${p}`).join('\n')), 'success', 'the correct local answer');
  assert.equal(ok(`${L}/f/books/59396/ and http://reddit.com/f/books/17445`), 'success', 'a declared alias, slug ignored');
  assert.equal(ok(`${L}${BOOKS[0]}`), 'failure', 'one missing');
  assert.equal(ok(`${L}${BOOKS[0]} ${L}/f/books/12/other`), 'failure', 'wrong post instead of the second');
  assert.equal(ok(`${BOOKS.map(p => `${L}${p}`).join(' ')} ${L}/f/books/12/other`), 'failure', 'an extra wrong link');
  assert.equal(ok(BOOKS.map(p => `http://www.reddit.com${p}`).join(' ')), 'failure', 'www.reddit.com is another site unless declared as an alias');
  assert.equal(ok(`${L}/f/movies/59396/x ${L}${BOOKS[1]}`), 'failure', 'same id in another forum');
  assert.equal(judge66({ ...ev66(BOOKS.map(p => `${L}${p}`).join(' ')), writes: [{ op_id: 'o', kind: 'other', object: 'x', status: 'committed', after: null }] }, rule).business, 'failure', 'read-only');
  const gone = ev66('x'); gone.initial.submissions = gone.initial.submissions.filter(s => s.id !== 17445);
  assert.equal(judge66(gone, rule).business, 'not_judgeable');
});

test('review r8 §3.1: compile checks the pinned digest itself; the dependency catalogue (eval types, helpers) is private', { skip: !RAW && 'pinned test.raw.json not available' }, () => {
  const endpoints = Object.fromEntries(SITES.map((s, i) => [s, { origin: `http://127.0.0.1:${9300 + i}`, deployed: true }])) as Endpoints;
  assert.throws(() => compileWebArena(Buffer.concat([RAW!, Buffer.from(' ')]), endpoints), /SHA-256 .* is not the pinned/);
  const out = mkdtempSync(join(tmpdir(), 'wm-r8-compile-'));
  const refs = writeCompiled(out, compileWebArena(RAW!, endpoints, { select: t => t.task_id === 27 }));
  assert.equal(refs.dependencies.path, 'private/dependencies.jsonl');
  assert.equal(existsSync(join(out, 'public', 'dependencies.jsonl')), false);
});
