import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { EnvironmentRecord } from '../adapters/types.js';
import type { AttemptEnded, AttemptRow } from '../attempts.js';
import { validateRunConfig } from '../config.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import type { VerdictRow } from '../types.js';
import { verifyLedger } from '../verifyLedger.js';
import { lockProblems, parseLock } from '../webarena/lock.js';
import type { SiteStates } from '../webarena/rules.js';
import { engineCalls, engineFaults, engineImages, running, testSites, webarenaPlan, type TestSites } from './ablation_webarena_support.js';

/**
 * WebArena cells end to end on the substitute site (test/substitute): copy, login, attempt, seal, judge, release. The
 * executor is the self-test one (plain HTTP through the lease's entry); the browser runs are in
 * ablation_e2e_webarena.test.ts. What the real images add is not shown here.
 */

const files = (dir: string): string[] => readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : [p]; });
const rowsOf = <T>(run: string, name: 'attempts' | 'verdicts' | 'dependencies') => readRows<T>(ledgerPath(shardDir(run, 0), name)).rows;
const ended = (run: string) => rowsOf<AttemptRow>(run, 'attempts').filter((r): r is AttemptEnded => r.type === 'attempt_ended');
const recordOf = (run: string, attempt_id: string) => JSON.parse(readFileSync(join(shardDir(run, 0), 'env', `${attempt_id}.json`), 'utf8')) as EnvironmentRecord;
const taskOf = (cell: string) => cell.split('/')[3];
const nothingLeft = (s: TestSites, why: string) => assert.deepEqual([running(s.root).length, engineImages(s.root).length], [0, 1], why);
const start = (s: TestSites, run: string, patch: object = {}) => runWorker(run, validateRunConfig(s.config(patch) as never), { worker: 0, workers: 1 });

test('pilot tasks run from lease to verdict; tasks that cannot run here stay pending with their reason; nothing is left', { timeout: 240_000 }, async () => {
  const s = await testSites('cells');
  nothingLeft(s, 'the lock removes its own copies');
  const run = webarenaPlan(join(s.dir, 'run'), ['27', '399', '595', '600', '44', '7'], ['L0']);
  const report = await start(s, run);
  assert.deepEqual([report.sealed, report.blocked, report.attempts], [3, 3, 3]);
  const verdicts = rowsOf<VerdictRow>(run, 'verdicts');
  assert.deepEqual(Object.fromEntries(verdicts.map(v => [taskOf(v.cell), [v.business, v.protocol, v.success, v.official]])), Object.fromEntries(['27', '399', '595'].map(t => [t, ['success', 'completed', true, null]])), 'the official column is off here and stays empty, not 0');
  assert.deepEqual(rowsOf<{ task_id: string; status: string; reasons: string[] }>(run, 'dependencies').map(d => [d.task_id, d.status, /not in the site lock|no business rule/.test(d.reasons.join())]).sort(), [['44', 'missing_dependency', true], ['600', 'missing_dependency', true], ['7', 'missing_dependency', true]]);

  const ledger = verifyLedger(run, 'publishable'), summary = summarizeRun(run);
  assert.deepEqual(ledger.problems, ['3 of 6 plan cells are not sealed (3 of them wait for a missing dependency: 3 task(s), e.g. task 44: site gitlab is not in the site lock)'], 'the plan keeps its tasks, so the run is not complete without them');
  assert.ok(summary.labels.some(l => l.startsWith('SUBSTITUTE SITES')) && summary.labels.some(l => l.startsWith('MISSING DEPENDENCY: 3 planned task(s)')), summary.labels.join('\n'));
  assert.equal(summary.groups.reduce((n, g) => n + g.missing_dependency, 0), 3);

  // What was sealed: the initial and the end state read from the database, and the change each receipt names.
  const bio = ended(run).find(r => taskOf(r.cell) === '399')!, record = recordOf(run, bio.attempt_id), before = record.initial_state as SiteStates, after = record.final_state as SiteStates;
  assert.deepEqual([before.sites.reddit!.facts.principal, before.sites.reddit!.changes], [[{ username: 'MarvelsGrantMan136', biography: null }], undefined]);
  assert.deepEqual(after.sites.reddit!.facts.principal, [{ username: 'MarvelsGrantMan136', biography: 'I am a robot' }]);
  assert.deepEqual(record.receipts.map(r => [r.status, r.effect?.kind === 'site_write' ? r.effect.changes.map(c => c.table) : null]), [['committed', ['users']]]);
  assert.deepEqual([record.site!.principals, record.site!.official.status, record.pending], [{ reddit: 'MarvelsGrantMan136' }, 'unavailable', 0]);

  // The login, the session and the eval spec are in no file of the run.
  const secrets = ['test1234', 'PHPSESSID', 'REMEMBERME', 'must_include', 'fuzzy_match', 'program_html'];
  for (const path of files(run)) { const text = readFileSync(path, 'utf8'), found = secrets.filter(x => text.includes(x)); assert.deepEqual(found, [], path); }
  nothingLeft(s, 'every copy and every frozen image is removed');
  assert.ok(engineCalls(s.root).filter(c => c[2] === 'run').every(c => c.includes('--pull=never')));

  const calls = engineCalls(s.root).length, again = await start(s, run);
  assert.deepEqual([again.attempts, again.sealed, again.blocked, engineCalls(s.root).length - calls, rowsOf(run, 'dependencies').length], [0, 0, 3, 0, 3], 'a second session starts nothing and says nothing twice');
});

test('a copy whose initial state is not the locked one gets no attempt and no verdict of success', { timeout: 120_000 }, async () => {
  const s = await testSites('drift'), image = engineImages(s.root)[0].id, path = join(s.root, 'images', image.slice(7), 'state.json');
  writeFileSync(path, readFileSync(path, 'utf8').replace('"biography":null', '"biography":"someone was here"'));
  const run = webarenaPlan(join(s.dir, 'run'), ['399'], ['L0']);
  await start(s, run, { max_attempts_per_cell: 1 });
  const [attempt] = ended(run), [verdict] = rowsOf<VerdictRow>(run, 'verdicts');
  assert.match(String(attempt.error), /initial state or task version differs from the run's frozen witness/);
  assert.deepEqual([attempt.outcome, verdict.success, verdict.business], ['harness_error', false, 'not_judgeable']);
  assert.deepEqual(recordOf(run, attempt.attempt_id).receipts, []);
  nothingLeft(s, 'the refused copy is removed');
});

test('the official evaluator gets only a copy that reads back as the sealed state; the business outcome does not depend on it', { timeout: 120_000 }, async () => {
  const s = await testSites('frozen');
  engineFaults(s.root, { drift_frozen: true });
  const run = webarenaPlan(join(s.dir, 'run'), ['399'], ['L0']);
  await start(s, run, { webarena: { ...(s.config().webarena as object), official: 'recorded', official_browser: 'chrome' } });
  const [verdict] = rowsOf<VerdictRow>(run, 'verdicts'), official = recordOf(run, verdict.attempt_id).site!.official;
  assert.deepEqual([verdict.business, verdict.success, verdict.official, verdict.official_detail?.status], ['success', true, null, 'unavailable']);
  assert.match(official.reason!, /not the sealed end state/);
  assert.equal(official.trace, null);
  nothingLeft(s, 'frozen copies and images are removed too');
});

test('a copy that cannot be started fails that attempt only; one that cannot be removed stops the session', { timeout: 180_000 }, async () => {
  const s = await testSites('engine');
  engineFaults(s.root, { fail: 'run' });
  const run = webarenaPlan(join(s.dir, 'run'), ['399', '595'], ['L0']);
  const report = await start(s, run, { max_attempts_per_cell: 1 });
  assert.deepEqual([report.attempts, report.sealed], [2, 2]);
  assert.ok(ended(run).every(r => r.outcome === 'harness_error' && /^acquire failed, everything created was removed: docker run/.test(String(r.error))), JSON.stringify(ended(run).map(r => r.error)));
  assert.ok(rowsOf<VerdictRow>(run, 'verdicts').every(v => v.business === 'not_judgeable' && !v.success), 'an environment that did not start is not a failed task');
  nothingLeft(s, 'nothing was made');

  engineFaults(s.root, { fail: 'rm' });
  const stuck = webarenaPlan(join(s.dir, 'stuck'), ['399', '595'], ['L0']);
  await assert.rejects(start(s, stuck), /quarantined/);
  assert.equal(ended(stuck).length, 1, 'the second task never started');
  await assert.rejects(start(s, stuck), /quarantined/, 'nor does the next session start while the copy is still there');
  assert.equal(ended(stuck).length, 1);
  engineFaults(s.root, {});
  const after = await start(s, stuck);
  assert.deepEqual([after.attempts, after.quarantined], [1, 0]);
  const { problems } = verifyLedger(stuck, 'publishable');
  assert.ok(problems.length > 0 && problems.every(p => /released unclean/.test(p)), `both cells are sealed, and the unclean release stays on record: ${problems.join('; ')}`);
  nothingLeft(s, 'the later session removed what the first one could not');
});

test('site lock: images by id, digests that belong to it, this release and these rules; the engine it was made on is part of it', async () => {
  const s = await testSites('lock'), bad = (patch: object) => lockProblems({ ...s.lock, ...patch }).join('; ');
  assert.deepEqual(parseLock(readFileSync(s.lockPath)).lock, JSON.parse(JSON.stringify(s.lock)));
  assert.deepEqual([s.lock.substitute_engine, Object.keys(s.lock.witnesses).sort()], [true, ['27', '399', '595']]);
  assert.match(bad({ sites: { reddit: { ...s.lock.sites.reddit!, image_id: 'postmill:latest' } } }), /full image id/);
  assert.match(bad({ sites: { reddit: { ...s.lock.sites.reddit!, image_id: `sha256:${'0'.repeat(64)}` } } }), /revision does not match/);
  assert.match(bad({ release: 'webarena@main' }), /release/);
  assert.match(bad({ rules: 'older' }), /rules/);
  assert.match(bad({ witnesses: { 27: { initial_sha256: 'x' } } }), /witness of task 27/);
  assert.match(bad({ note: 1 }), /unknown key note/);
  assert.match(bad({ sites: { homepage: { ...s.lock.sites.reddit! } } }), /homepage/);
  const run = webarenaPlan(join(s.dir, 'run'), ['399'], ['L0']);
  await assert.rejects(start(s, run, { webarena: { lock: s.lockPath, official: 'off' } }), /substitute engine; it is not for real containers/);
  for (const launcher of ['process'] as const) assert.throws(() => validateRunConfig(s.config({ isolation: { launcher } } as never) as never), /do not carry adapter "webarena" yet/);
});
