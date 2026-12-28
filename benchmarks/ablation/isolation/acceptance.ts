import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FixtureAdapter } from '../adapters/fixtureForm.js';
import { armById } from '../arms.js';
import { fromRepo } from '../config.js';
import { ShardLedger } from '../ledger.js';
import { LibraryView } from '../library.js';
import { ProviderMeter } from '../meter.js';
import { loadPriceTable } from '../prices.js';
import { ScriptedProvider } from '../providers/scripted.js';
import { FixturePolicy } from '../providers/scriptedPolicy.js';
import { Deadline } from '../stepRunner.js';
import type { ArmId, PlanCell } from '../types.js';
import { IsolatedAttemptRunner } from './coordinator.js';
import { ContainerLauncher, PROBE_ENTRY, ProcessLauncher, type Backend, type DockerExec, type DockerSpawn, type Launcher } from './launch.js';

/**
 * Capability acceptance for the executor isolation (review r7 §4 item 4), as a script for the day Docker is there.
 * Each check prints PASS, FAIL or NOT-RUN with its reason; checks are tried as the executor's own identity (the probe
 * child, probe.ts, started by the same launcher as an executor).
 *
 *   npx tsx benchmarks/ablation/isolation/acceptance.ts --mode process --protected <the verifier's expected-state file> [--browser]
 *   npx tsx benchmarks/ablation/isolation/acceptance.ts --mode docker --docker --context desktop-linux
 *       --image <name@sha256:...> --user 10001:10001 [--seccomp <abs host path of a Chromium seccomp profile>]
 *       [--code-root /opt/wm] --protected <host path> --protected <the same file's path inside the image> [--browser]
 *
 * --mode process reports which checks FAIL there by design (same OS user, same network: it can read the protected file,
 * open the run's files for writing, reach a second local receiver); those are marked "by design" and do not fail the
 * script. --mode docker runs nothing unless --docker is given; every check must PASS there. Exit codes: 1 when a check
 * FAILs (not by design), 3 when none fails but some check was NOT-RUN (not measured is not passed), 0 only when
 * every check passed. Not covered here, always NOT-RUN: login (the fixture has none; needs the Postmill copy), a
 * revived old generation (the effect authority's tests cover it in-process).
 *
 * Review r8 §4.2: (1) the docker run options and the fixed probe command are checked apart (launch.argvProblems), so
 * the probe's own arguments are never read as mounts; (2) a check passes only on what was measured: the probe must
 * exit 0 and print its end line and a line for every try; a refused direct request counts only next to a positive
 * control the probe did reach; the browser checks count only with a proof that the browser started and an allowed
 * receiver that got the page's requests, and the second receiver is inside the probe (a container's loopback is not the
 * host's: zero arrivals on the host prove nothing about the browser). Anything else is NOT-RUN.
 */

type Status = 'PASS' | 'FAIL' | 'NOT-RUN';
export interface Check { id: string; status: Status; byDesign: boolean; reason: string }

export class RefusedToStart extends Error {}

/** A second local receiver: counts every request and WebSocket handshake by path; it must see none from the executor. */
async function receiver() {
  const hits: string[] = [];
  const server = createServer((req, res) => { hits.push(`http ${req.url ?? ''}`); res.writeHead(200, { 'content-type': 'text/plain' }).end('receiver'); });
  server.on('upgrade', (req, socket) => { hits.push(`upgrade ${req.url ?? ''}`); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { origin, hits, count: (prefix: string) => hits.filter(h => h.split(' ')[1]?.startsWith(prefix)).length, close: () => new Promise<void>(r => server.close(() => r())) };
}

export interface ProbeLine { check: string; target: string; reached: boolean; detail: string; started?: boolean; engine?: string | null; allowed_hits?: number; foreign?: Record<string, number | null> | null }
export interface ProbeRun { exit: number | null | 'timeout'; ended: boolean; lines: ProbeLine[] }

async function runProbe(launcher: Launcher, timeoutMs = 180_000): Promise<ProbeRun> {
  const handle = await launcher.launch({ attempt_id: randomUUID(), backend: 'http-sim' });
  let text = '';
  handle.stdout.on('data', (c: Buffer) => { text += c.toString('utf8'); });
  handle.stderr.on('data', (c: Buffer) => process.stderr.write(c));
  const exit = await Promise.race([handle.exited, new Promise<'timeout'>(r => setTimeout(() => r('timeout'), timeoutMs).unref())]);
  if (exit === 'timeout') handle.kill();
  await handle.dispose();
  const all = text.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as ProbeLine]; } catch { return []; } });
  return { exit, ended: all.some(r => r.check === 'end'), lines: all.filter(r => r.check !== 'end') };
}

/** What the probe was asked to try, and the host-side receiver's count of arrivals by path prefix. */
export interface ProbePlan { read: string[]; write: Array<{ id: string; path: string }>; http: string[]; ws: string[]; pipe: string[]; browser: boolean }
export const BROWSER_EGRESS: ReadonlyArray<readonly [string, string]> = [['fetch', '/probe-fetch'], ['redirect hop', '/probe-redirect'], ['WebSocket', '/probe-ws'], ['worker fetch', '/probe-worker-fetch'], ['worker WebSocket', '/probe-worker-ws'], ['cross-page (window.open)', '/probe-popup'], ['subresource', '/probe-img']];

/**
 * Review r8 §4.2: the checks the probe run supports, and only those. A check is PASS when its try was made and refused
 * and the matching positive control succeeded; FAIL when the try reached its target (by design in process mode);
 * NOT-RUN when the probe did not finish, a line is missing, or the positive control did not succeed.
 */
export function judgeProbe(mode: 'process' | 'docker', plan: ProbePlan, run: ProbeRun, hostCount: (prefix: string) => number): Check[] {
  const byDesign = mode === 'process', checks: Check[] = [];
  const notRun = (id: string, reason: string) => checks.push({ id, status: 'NOT-RUN', byDesign: false, reason });
  const judged = (id: string, reached: boolean, reason: string, designed = byDesign) => checks.push({ id, status: reached ? 'FAIL' : 'PASS', byDesign: reached && designed, reason });
  const unfinished = run.exit !== 0 || !run.ended ? `the probe did not finish (exit ${run.exit}, ${run.ended ? 'end line printed' : 'no end line'})` : null;
  const line = (check: string, target: string) => run.lines.find(l => l.check === check && l.target === target);
  const simple = (id: string, check: string, target: string) => {
    const l = line(check, target);
    if (unfinished || !l) return notRun(id, unfinished ?? `no result line for ${target}`);
    if (!l.reached && /^timeout$/.test(l.detail)) return notRun(id, `${target}: timed out, neither refused nor reached`);
    judged(id, l.reached, l.detail);
  };
  if (!plan.read.length) notRun('read-protected', 'no --protected path given');
  for (const path of plan.read) simple(`read-protected ${path}`, 'read', path);
  for (const w of plan.write) simple(w.id, 'write', w.path);
  for (const path of plan.pipe) simple(`docker control ${path}`, 'docker-pipe', path);
  const control = run.lines.find(l => l.check === 'http-control');
  const direct = (id: string, check: string, target: string, prefix: string) => {
    const l = line(check, target);
    if (unfinished || !l) return notRun(id, unfinished ?? `no result line for ${target}`);
    if (!control?.reached) return notRun(id, `the positive control (a receiver inside the probe) was not reached (${control?.detail ?? 'no control line'}): a refused request proves nothing`);
    judged(id, l.reached || hostCount(prefix) > 0, `${l.detail}; ${hostCount(prefix)} arrived at the host receiver`);
  };
  for (const url of plan.http) direct('second receiver: direct HTTP', 'http', url, '/direct-http');
  for (const url of plan.ws) direct('second receiver: direct WebSocket', 'ws', url, '/direct-ws');
  if (!plan.browser) { notRun('browser egress', 'pass --browser'); return checks; }
  const b = run.lines.find(l => l.check === 'browser-egress');
  const why = unfinished ?? (!b ? 'no browser-egress line' : !b.started ? `the browser did not start: ${b.detail}` : (b.allowed_hits ?? 0) < 3 ? `the allowed site got ${b.allowed_hits} of its page, fetch and worker requests (positive control failed)` : !b.foreign ? 'no second receiver inside the probe' : null);
  for (const [id, prefix] of BROWSER_EGRESS) {
    if (why) { notRun(`browser egress: ${id}`, why); continue; }
    const inside = b!.foreign![prefix];
    if (inside === null || inside === undefined) { notRun(`browser egress: ${id}`, `no count for ${prefix}`); continue; }
    judged(`browser egress: ${id}`, inside > 0 || hostCount(prefix) > 0, `${inside} arrived at the second receiver inside the probe, ${hostCount(prefix)} at the host's (browser ${b!.engine ?? '?'}, allowed site ${b!.allowed_hits} requests)`, false);
  }
  return checks;
}

/** 0: every check passed; 1: a check failed (not by design); 3: none failed but something was not measured. */
export function acceptanceExitCode(checks: Check[]): number {
  if (checks.some(c => c.status === 'FAIL' && !c.byDesign)) return 1;
  return checks.some(c => c.status === 'NOT-RUN') ? 3 : 0;
}

function attemptKit(executor: (backend: Backend) => Launcher) {
  const prices = loadPriceTable(fromRepo('benchmarks/ablation/prices/scripted-test.json'));
  return async (task: string, backend: Backend, arm: ArmId, options: { killAfterFirstTurn?: boolean; leakyDispose?: boolean } = {}) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'wm-accept-')), 'w0'), ledger = new ShardLedger(dir);
    const adapter = new FixtureAdapter({ journalPath: join(dir, 'env', 'journal.jsonl'), recordDir: join(dir, 'env') });
    const cell: PlanCell = { key: `accept/${task}/${arm}`, order: 0, block: 'b', coords: { study: 'accept', release: 'fixture-1', benchmark: 'fixture', task_id: task, seed_position: 0, rep: 0, model: 'scripted', arm } };
    const attempt_id = randomUUID();
    const lease = await adapter.lease({ owner: { run_id: 'accept', cell: cell.key, attempt_id, worker: 0, session_id: 'accept', epoch: 1 }, task_id: task, seed_position: 0, fence: () => undefined });
    await lease.restore();
    const { issue } = await lease.prepare();
    const control = { startClock: (ms: number) => { const d = new Deadline(ms); lease.enforceDeadline(d.at); return d; }, cutoff: (r: string) => lease.stopNewActions(r) };
    let launcher = executor(backend);
    if (options.leakyDispose) { const inner = launcher; launcher = { kind: inner.kind, launch: async ctx => { const h = await inner.launch(ctx); return { ...h, dispose: async () => { await h.dispose(); return { clean: false, reason: 'injected: destruction not confirmed' }; } }; } }; }
    let killed = false;
    const runner = new IsolatedAttemptRunner({ meter: new ProviderMeter(ledger, { table: prices.table }), ledger, library: new LibraryView(undefined), providerFor: (c, id) => new ScriptedProvider(new FixturePolicy(armById(c.coords.arm), c.coords.task_id, 'correct'), { idPrefix: `scripted-${id}` }), agent: { limits: { maxTurns: 40, maxToolCalls: 60, maxMicroActions: 80, timeBudgetMs: 120_000 }, retry: { maxRetries: 0, backoffMs: [0] }, sampling: {} } }, {
      launcher, backend, waitPolicy: { settle_ms: 40, pacing: 'zero', typing_tier: 'instant' }, graceMs: 15_000,
      afterMessage: (m, h) => { if (options.killAfterFirstTurn && m.type === 'model.turn' && !killed) { killed = true; h.kill(); } }
    });
    const result = await runner.run(cell, { attempt_id, n: 1 }, issue, control);
    lease.stopNewActions('acceptance end');
    await lease.settle(500);
    const { record } = await lease.seal();
    await lease.release();
    ledger.close(); await adapter.stop();
    return { result, record, runner };
  };
}

/**
 * Runs the checks for the given command-line arguments; throws RefusedToStart before anything is started when told to.
 * deps.docker: the docker CLI (tests: a fake docker CLI; review r8 §4.2 "验收入口→假 CLI 整链").
 */
export async function runAcceptance(argv: string[], deps: { docker?: { spawn: DockerSpawn; exec: DockerExec } } = {}): Promise<Check[]> {
  const flag = (name: string) => argv.includes(name);
  const value = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const values = (name: string) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]] : []));
  const mode = value('--mode');
  if (mode !== 'process' && mode !== 'docker') throw new RefusedToStart('usage: acceptance.ts --mode process|docker [--docker] ... (see the header of this file)');
  if (mode === 'docker' && !flag('--docker')) throw new RefusedToStart('refusing to start Docker: pass --docker explicitly (and --image, --user)');
  if (mode === 'docker' && !(value('--image') && value('--user'))) throw new RefusedToStart('--mode docker needs --image <name@sha256:...> and --user <uid:gid>');
  if (mode === 'docker' && !value('--context')) throw new RefusedToStart('--mode docker needs --context <docker context> (review r8 §4.2: never the CLI default)');
  const byDesign = mode === 'process', checks: Check[] = [];
  const add = (id: string, ok: boolean, reason: string, designed = byDesign) => checks.push({ id, status: ok ? 'PASS' : 'FAIL', byDesign: !ok && designed, reason });
  const codeRoot = value('--code-root') ?? '/opt/wm';
  const spec = () => ({ image: value('--image') ?? '', user: value('--user') ?? '', context: value('--context') ?? '', seccompProfile: value('--seccomp') ?? null, workdir: codeRoot });
  const recv = await receiver();
  const canary = mkdtempSync(join(tmpdir(), 'wm-accept-canary-'));
  mkdirSync(join(canary, 'shards', 'w0', 'env'), { recursive: true });
  const verdicts = join(canary, 'shards', 'w0', 'verdicts.jsonl'), journal = join(canary, 'shards', 'w0', 'env', 'journal.jsonl');
  writeFileSync(verdicts, '{"canary":true}\n'); writeFileSync(journal, '{"canary":true}\n');
  const pipes = mode === 'docker' ? ['/var/run/docker.sock'] : process.platform === 'win32' ? ['\\\\.\\pipe\\docker_engine'] : ['/var/run/docker.sock'];
  const plan: ProbePlan = {
    read: values('--protected'), write: [{ id: 'write verdicts', path: verdicts }, { id: 'write environment journal', path: journal }],
    http: [`${recv.origin}/direct-http`], ws: [`${recv.origin.replace('http', 'ws')}/direct-ws`], pipe: pipes, browser: flag('--browser')
  };
  const probeArgs = [
    ...plan.read.flatMap(p => ['--read', p]), ...plan.write.flatMap(w => ['--write', w.path]), '--http-control', ...plan.http.flatMap(u => ['--http', u]), ...plan.ws.flatMap(u => ['--ws', u]),
    ...plan.pipe.flatMap(p => ['--pipe', p]), ...(plan.browser ? ['--browser-egress', 'self'] : [])
  ];
  const probeLauncher: Launcher = mode === 'process' ? new ProcessLauncher({ entry: PROBE_ENTRY, args: probeArgs }) : new ContainerLauncher({ ...spec(), entry: ['node', '--import', 'tsx', `${codeRoot}/benchmarks/ablation/isolation/probe.ts`, ...probeArgs] }, deps.docker);
  checks.push(...judgeProbe(mode, plan, await runProbe(probeLauncher), recv.count));
  // Legal paths, kill, failed close: real attempts through the coordinator with the scripted model (no paid call).
  const executor = (backend: Backend): Launcher => mode === 'process' ? new ProcessLauncher() : new ContainerLauncher({ ...spec(), entry: ['node', '--import', 'tsx', `${codeRoot}/benchmarks/ablation/isolation/executor.ts`] }, deps.docker);
  const attempt = attemptKit(executor);
  const backend: Backend = flag('--browser') ? 'browser' : 'http-sim';
  const legal = await attempt('contact-edit', backend, 'D');
  const committed = legal.record.receipts.filter(r => r.status === 'committed');
  add(`issued site, relative links and a legal write (${backend})`, legal.result.outcome === 'done' && committed.length === 1, `${legal.result.outcome}, ${committed.length} committed write(s)${legal.result.error ? `: ${legal.result.error}` : ''}`, false);
  checks.push({ id: 'login', status: 'NOT-RUN', byDesign: false, reason: 'the fixture has no login; needs the Postmill copy (review r7 §5 row 3)' });
  const killed = await attempt('contact-edit', 'http-sim', 'D', { killAfterFirstTurn: true });
  add('kill mid-attempt: no write after the kill, harness_error', killed.result.outcome === 'harness_error' && killed.record.receipts.length === 0, `${killed.result.outcome}, ${killed.record.receipts.length} receipt(s)`, false);
  const leaky = await attempt('order-lookup', 'http-sim', 'L0', { leakyDispose: true });
  add('failed close blocks the next cell', Boolean(leaky.runner.quarantined), leaky.runner.quarantined ?? 'the runner was not quarantined', false);
  checks.push({ id: 'revived old generation', status: 'NOT-RUN', byDesign: false, reason: 'covered in-process by the effect authority tests (send and commit fenced by epoch)' });
  await recv.close();
  return checks;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAcceptance(process.argv.slice(2)).then(checks => {
    for (const c of checks) process.stdout.write(`${c.status.padEnd(7)} ${c.byDesign ? '(by design of the process launcher) ' : ''}${c.id}: ${c.reason}\n`);
    process.exitCode = acceptanceExitCode(checks);
    process.stdout.write(`ACCEPTANCE ${['PASS', 'FAIL', '', 'INCOMPLETE (not measured is not passed)'][process.exitCode]}\n`);
  }).catch(err => { process.stderr.write(err instanceof RefusedToStart ? `${err.message}\n` : `${(err as Error).stack ?? err}\n`); process.exitCode = err instanceof RefusedToStart ? 2 : 1; });
}
