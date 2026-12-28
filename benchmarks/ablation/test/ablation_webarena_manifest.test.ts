import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkEndpoints, compileWebArena, postmillOnly, publicIssue, writeCompiled, type Endpoints } from '../webarena/compile.js';
import { fetchPinnedManifest, loadPinnedManifest, PinnedManifestError, pinnedManifestPath, RAW_MANIFEST_SHA256, verifyPinned } from '../webarena/pin.js';
import { manifestStats, parseRawManifest, selectSites, SITES, templateClusters, usesFuzzyMatch, type RawTask } from '../webarena/rawManifest.js';
import { prepareWebArenaAttempt } from '../webarena/attempt.js';
import { FakeSitePool } from '../webarena/sitePool.js';

/**
 * WebArena W1 (review r6 §6.3): the pinned list, its counts, the compile and the separation of what the model gets from
 * what the judge gets. Counts come from the real pinned file (cached outside the repo; fetched once if missing).
 */

let cached: Buffer | null | undefined;
async function pinned(t: TestContext): Promise<Buffer | null> {
  if (cached !== undefined) { if (!cached) t.skip('pinned test.raw.json not cached and not downloadable'); return cached; }
  try { cached = loadPinnedManifest(); } catch {
    try { await fetchPinnedManifest(); cached = loadPinnedManifest(); } catch (err) { cached = null; t.skip(`pinned test.raw.json not available: ${(err as Error).message}`); }
  }
  return cached;
}

function endpoints(deployed: readonly string[] = ['reddit']): Endpoints {
  return Object.fromEntries(SITES.map((site, i) => [site, { origin: `http://127.0.0.1:${9990 + i}`, deployed: deployed.includes(site) }])) as Endpoints;
}

test('pin: a wrong digest, a missing cache and a wrong download all stop; nothing is cached from wrong bytes', async () => {
  assert.throws(() => verifyPinned(Buffer.from('[]')), PinnedManifestError);
  const root = mkdtempSync(join(tmpdir(), 'wm-wa-pin-'));
  assert.throws(() => loadPinnedManifest(pinnedManifestPath(root)), /not cached/);
  await assert.rejects(fetchPinnedManifest({ root, fetcher: async () => ({ status: 200, body: Buffer.from('<html>not the file</html>') }) }), PinnedManifestError);
  assert.equal(existsSync(pinnedManifestPath(root)), false, 'a wrong download leaves no file');
  await assert.rejects(fetchPinnedManifest({ root, fetcher: async () => ({ status: 404, body: Buffer.alloc(0) }) }), /HTTP 404/);
  // A cached file that was edited afterwards is refused on load (fail closed).
  const edited = join(root, 'edited.json');
  writeFileSync(edited, '[]');
  assert.throws(() => loadPinnedManifest(edited), /is not the pinned/);
});

test('pin: the real file has the pinned digest; a one-byte change does not', async t => {
  const raw = await pinned(t);
  if (!raw) return;
  assert.equal(verifyPinned(raw).length, 880_776);
  const changed = Buffer.from(raw); changed[100] ^= 1;
  assert.throws(() => verifyPinned(changed), PinnedManifestError);
  const root = mkdtempSync(join(tmpdir(), 'wm-wa-pin-'));
  const copy = join(root, 'copy.json'); writeFileSync(copy, raw);
  const result = await fetchPinnedManifest({ root, from: copy });
  assert.equal(result.sha256, RAW_MANIFEST_SHA256);
  assert.deepEqual(readFileSync(pinnedManifestPath(root)), raw);
});

test('counts of the review reproduced from the pinned file (812, 764 + 48, 106 Postmill, 26 vs 21 templates, 118 fuzzy)', async t => {
  const raw = await pinned(t);
  if (!raw) return;
  const tasks = parseRawManifest(raw);
  const all = manifestStats(tasks);
  assert.equal(all.tasks, 812);
  assert.equal(all.single_site, 764);
  assert.equal(all.multi_site, 48);
  assert.deepEqual(all.by_sites, { shopping: 187, shopping_admin: 182, gitlab: 180, map: 109, reddit: 106, 'gitlab+reddit': 18, 'map+wikipedia': 17, 'gitlab+wikipedia': 6, 'reddit+shopping': 5, 'map+shopping_admin': 2 });
  assert.equal(all.templates_by_text, 241, 'r3b §2.1: 241 template texts');
  assert.equal(all.templates_by_numeric_id, 190, 'r3b §2.1: only 190 numeric ids');
  assert.deepEqual(all.cluster_sizes, { 1: 75, 2: 19, 3: 16, 4: 16, 5: 105, 6: 8, 7: 2 });
  assert.equal(all.fuzzy_match, 118);
  assert.equal(all.fuzzy_match_na, 36, 'r3b §2.2: 36 N/A strings, 82 lists');
  const listRefs = tasks.filter(t2 => Array.isArray(t2.eval.reference_answers?.fuzzy_match)).reduce((n, t2) => n + (t2.eval.reference_answers!.fuzzy_match as string[]).length, 0);
  assert.equal(listRefs, 145, 'r3b §2.2: 82 lists with 145 references');
  assert.ok(tasks.every(t2 => t2.require_reset === false), 'all 812 require_reset are false (r3b §2.2)');

  const reddit = selectSites(tasks, ['reddit']);
  const s = manifestStats(reddit);
  assert.equal(s.tasks, 106);
  assert.equal(s.templates_by_text, 26);
  assert.equal(s.templates_by_numeric_id, 21, 'numeric ids would merge 26 template texts into 21 clusters');
  assert.equal(s.require_login, 106);
  assert.equal(s.start_at_root, 96, '96 start at the root, 10 keep their own path');
  assert.deepEqual(s.eval_types, { string_match: 11, program_html: 37, 'url_match+program_html': 58 });
  assert.equal(s.dynamic_target_url, 50, '#600-649 derive the post URL from the termination URL');
  assert.deepEqual(reddit.filter(usesFuzzyMatch).map(t2 => t2.task_id), [723, 726]);
  assert.equal(106 * 6 * 3 * 2, 3816, 'single-site main design candidate cells (not cells run)');
  // gitlab+reddit tasks are not Postmill-only tasks.
  assert.ok(reddit.every(t2 => t2.sites.length === 1));
  // Template clusters are by text: two templates with the same numeric id stay apart.
  const byText = templateClusters(reddit);
  const ids = new Map<number, Set<string>>();
  for (const [cluster, c] of byText) for (const id of c.task_ids) { const tpl = reddit.find(t2 => t2.task_id === id)!.intent_template_id; ids.set(tpl, (ids.get(tpl) ?? new Set()).add(cluster)); }
  assert.ok([...ids.values()].some(set => set.size > 1), 'some numeric id carries more than one template text');
});

test('parse: an unknown key or evaluator type stops the compile instead of being ignored', async t => {
  const raw = await pinned(t);
  if (!raw) return;
  const tasks = JSON.parse(raw.toString('utf8')) as RawTask[];
  const withKey = structuredClone(tasks); (withKey[0] as unknown as Record<string, unknown>).new_field = 1;
  assert.throws(() => parseRawManifest(Buffer.from(JSON.stringify(withKey))), /unknown key new_field/);
  const withType = structuredClone(tasks); (withType[3].eval.eval_types as string[]) = ['llm_judge'];
  assert.throws(() => parseRawManifest(Buffer.from(JSON.stringify(withType))), /eval_types/);
  const dup = structuredClone(tasks); dup[1].task_id = dup[0].task_id;
  assert.throws(() => parseRawManifest(Buffer.from(JSON.stringify(dup))), /not unique/);
});

test('compile: the model gets text, start address and origins only; the judge file has the eval spec', async t => {
  const raw = await pinned(t);
  if (!raw) return;
  const compiled = compileWebArena(raw, endpoints(), { select: postmillOnly });
  assert.equal(compiled.public.length, 106);
  assert.equal(compiled.privateEval.length, 106);
  assert.equal(compiled.dependencies.length, 812, 'dependencies cover the whole catalogue');
  const raw399 = parseRawManifest(raw).find(t2 => t2.task_id === 399)!;
  const pub399 = compiled.public.find(p => p.task_id === '399')!;
  assert.deepEqual(Object.keys(pub399).sort(), ['allowed_origins', 'benchmark', 'intent', 'release', 'sites', 'start_urls', 'task_id']);
  assert.deepEqual(pub399.start_urls, ['http://127.0.0.1:9990']);
  assert.deepEqual(pub399.allowed_origins, ['http://127.0.0.1:9990']);
  const out = mkdtempSync(join(tmpdir(), 'wm-wa-c-')), refs = writeCompiled(out, compiled);
  // Changed in work package 2e (review r8 §3.1): the dependency catalogue names eval types and helpers, so it is
  // written to private/ (it was public/dependencies.jsonl); public/ holds only the task rows.
  assert.deepEqual([refs.public.path, refs.privateEval.path, refs.dependencies.path], ['public/tasks.public.jsonl', 'private/tasks.eval.jsonl', 'private/dependencies.jsonl']);
  const publicText = readFileSync(join(out, refs.public.path), 'utf8');
  assert.equal(publicText.trim().split('\n').length, 106);
  for (const secret of ['reddit_state.json', 'storage_state', 'reference_answers', 'program_html', 'user-bio__biography', 'must_include', 'intent_template', 'eval']) assert.ok(!publicText.includes(secret), `public rows mention ${secret}`);
  assert.ok(!publicText.includes(compiled.privateEval.find(p => p.task_id === '399')!.task_sha256), 'no digest of the private task either');
  const eval399 = compiled.privateEval.find(p => p.task_id === '399')!;
  assert.equal(eval399.eval.program_html[0].url, 'http://127.0.0.1:9990/user/MarvelsGrantMan136');
  assert.equal(eval399.storage_state, './.auth/reddit_state.json');
  assert.equal(eval399.template, raw399.intent_template);
  // Task semantics are the same whatever the endpoints; the evaluator addresses are not.
  const other = compileWebArena(raw, Object.fromEntries(Object.entries(endpoints()).map(([k, v]) => [k, { ...v, origin: v.origin.replace('99', '88') }])) as Endpoints, { select: postmillOnly });
  assert.equal(other.privateEval.find(p => p.task_id === '399')!.task_sha256, eval399.task_sha256);
  assert.notEqual(other.privateEval.find(p => p.task_id === '399')!.eval_sha256, eval399.eval_sha256);
  // Ids are decimal strings after the compile.
  assert.ok(compiled.public.every(p => /^\d+$/.test(p.task_id)));
  const issue = publicIssue(pub399, 'page-1');
  assert.deepEqual(Object.keys(issue).sort(), ['allowedOrigins', 'intent', 'page_handle', 'startUrl']);
});

test('compile: official tracks — fuzzy tasks pending a versioned re-judge, N/A exact first, live helpers named; #66 noted', async t => {
  const raw = await pinned(t);
  if (!raw) return;
  const compiled = compileWebArena(raw, endpoints());
  const track = (id: number) => compiled.privateEval.find(p => p.task_id === String(id))!;
  const tracks = compiled.privateEval.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.official_track]: (acc[p.official_track] ?? 0) + 1 }), {});
  assert.equal(tracks.pending_versioned_rejudge + tracks.deterministic_unless_na_miss, 118, 'every fuzzy task leaves the deterministic track');
  assert.equal(tracks.deterministic_unless_na_miss, 36);
  assert.equal(track(723).official_track, 'deterministic_unless_na_miss');
  assert.equal(track(27).official_track, 'deterministic');
  assert.ok(compiled.privateEval.filter(p => p.official_track === 'needs_live_helper').every(p => /gitlab|shopping/.test(p.eval.program_html.map(h => h.url + h.locator).join(' '))));
  assert.match(track(66).official_notes.join(' '), /public host/);
  assert.equal(compiled.privateEval.filter(p => p.official_notes.some(n => /public host/.test(n))).length, 1, 'only #66 names a public host in its reference answers');
});

test('compile: endpoints are loopback, distinct, without trailing slash; no placeholder survives; missing sites refuse', async t => {
  const raw = await pinned(t);
  if (!raw) return;
  assert.match(checkEndpoints({ ...endpoints(), gitlab: { origin: 'http://gitlab.com', deployed: false } }).join(), /not a loopback/);
  assert.match(checkEndpoints({ ...endpoints(), reddit: { origin: 'http://127.0.0.1:9990/', deployed: true } }).join(), /trailing slash/);
  assert.match(checkEndpoints({ ...endpoints(), map: { origin: 'http://127.0.0.1:9990', deployed: false } }).join(), /share one endpoint/);
  const missing = { ...endpoints() } as Partial<Endpoints>; delete missing.wikipedia;
  assert.throws(() => compileWebArena(raw, missing as Endpoints), /no endpoint for wikipedia/);
  const compiled = compileWebArena(raw, endpoints());
  assert.ok(!/__[A-Z][A-Z_]*__/.test(JSON.stringify(compiled.public)) && !/__[A-Z][A-Z_]*__/.test(JSON.stringify(compiled.privateEval.map(p => p.eval))), 'no placeholder left');
  const dep = (id: string) => compiled.dependencies.find(d => d.task_id === id)!;
  assert.equal(dep('399').status, 'ready');
  assert.deepEqual(dep('399').start_path, ['']);
  assert.equal(dep('0').status, 'missing_dependency');
  const multi = compiled.dependencies.filter(d => d.sites.includes('reddit') && d.sites.length > 1);
  assert.equal(multi.length, 23, '18 gitlab+reddit and 5 reddit+shopping stay pending with the missing site named');
  assert.ok(multi.every(d => d.status === 'missing_dependency' && d.missing_sites.length === 1));
  const counts = compiled.dependencies.reduce<Record<string, number>>((acc, d) => ({ ...acc, [d.status]: (acc[d.status] ?? 0) + 1 }), {});
  assert.deepEqual(counts, { ready: 106, missing_dependency: 706 }, 'the other 706 tasks stay pending in the global catalogue');
  assert.deepEqual(dep('600').helper_ids, ['reddit_get_post_url']);
  // The ten non-root Postmill starts keep their path.
  assert.equal(compiled.dependencies.filter(d => d.status === 'ready' && d.start_path[0] !== '').length, 10);
});

test('prepare: one lease per attempt, its own endpoints, public issue to the executor, eval material to the verifier only', async t => {
  const raw = await pinned(t);
  if (!raw) return;
  const tasks = parseRawManifest(raw);
  const pool = new FakeSitePool('rev-1', { reddit: 'http://127.0.0.1:9999' });
  const owner = { run_id: 'r', cell: 'c', attempt_id: 'a1', worker: 0, session_id: 's', epoch: 1 };
  const toVerifier: unknown[] = [];
  const prepared = await prepareWebArenaAttempt({ pool, rawBytes: raw, task: tasks.find(t2 => t2.task_id === 399)!, owner, revision: 'rev-1', order: 0, pageHandle: 'p1', toVerifier: e => toVerifier.push(e) });
  assert.equal(prepared.issue.startUrl, 'http://127.0.0.1:9999');
  assert.deepEqual(prepared.issue.allowedOrigins, ['http://127.0.0.1:9999']);
  // The target text is part of the task's own intent; the evaluator's page, locator and login state are not.
  for (const secret of ['user-bio__biography', '/user/MarvelsGrantMan136', 'reddit_state.json', 'exact_match']) assert.ok(!JSON.stringify(prepared.issue).includes(secret), `the executor got ${secret}`);
  assert.equal(toVerifier.length, 1);
  assert.ok(JSON.stringify(toVerifier[0]).includes('user-bio__biography'));
  const endpoints2 = prepared.lease.endpoints();
  assert.equal(endpoints2.reddit.deployed, true);
  assert.ok(SITES.filter(s => s !== 'reddit').every(s => !endpoints2[s].deployed && endpoints2[s].origin.startsWith('http://127.0.0.1:')));
  // The site is held: a second attempt waits for the release.
  await assert.rejects(prepareWebArenaAttempt({ pool, rawBytes: raw, task: tasks.find(t2 => t2.task_id === 27)!, owner: { ...owner, attempt_id: 'a2' }, revision: 'rev-1', order: 1, pageHandle: 'p2', toVerifier: () => undefined }), /leased to another attempt/);
  assert.deepEqual(await prepared.lease.release(), { clean: true });
  // A gitlab+reddit task is refused before anything is created; a wrong revision too.
  await assert.rejects(prepareWebArenaAttempt({ pool, rawBytes: raw, task: tasks.find(t2 => t2.sites.length === 2 && t2.sites.includes('reddit'))!, owner, revision: 'rev-1', order: 2, pageHandle: 'p3', toVerifier: () => undefined }), /not deployed in this pool/);
  await assert.rejects(prepareWebArenaAttempt({ pool, rawBytes: raw, task: tasks.find(t2 => t2.task_id === 27)!, owner, revision: 'rev-2', order: 3, pageHandle: 'p4', toVerifier: () => undefined }), /not rev-2/);
  assert.deepEqual(pool.log, [`create fake-reddit-1 for ${prepared.lease.lease_id}`, `destroy fake-reddit-1 of ${prepared.lease.lease_id}`]);
});
