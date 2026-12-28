import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateRunConfig, type RunConfig } from '../config.js';
import { acceptanceExitCode, judgeProbe, runAcceptance, type ProbePlan, type ProbeRun } from '../isolation/acceptance.js';
import { argvProblems, classifyInspect, ContainerLauncher, containerArgv, minimalEnv, PROBE_ENTRY, ProcessLauncher, splitRunArgv, TSX_IMPORT, type ContainerSpec, type DockerExec } from '../isolation/launch.js';
import { ledgerPath, readRows, shardDir } from '../ledger.js';
import { writePlan } from '../plan.js';
import { runWorker } from '../session.js';
import { summarizeRun } from '../summarize.js';
import { verifyLedger } from '../verifyLedger.js';

/**
 * Review r8 §4.2 (容器验收命令…启动 Docker 之前就拒绝自身参数; 不能把没测到算通过; 销毁不能靠 inspect 非零) and the run
 * config's container launcher, offline: a fake docker CLI (tests/ablation_isolation_fakedocker.ts) plays the engine.
 * It isolates nothing, so what the acceptance script reports through it is the script's own logic, never a claim that a
 * container isolates. Docker itself is not started anywhere here.
 */

const repo = join(import.meta.dirname, '../../..');
const IMAGE = `ghcr.io/example/wm-executor@sha256:${'b'.repeat(64)}`;
const FAKE_DOCKER = join(import.meta.dirname, 'ablation_isolation_fakedocker.ts');
const ctx = { attempt_id: '11111111-2222-4333-8444-555555555555', backend: 'http-sim' as const };
const spec = (patch: Partial<ContainerSpec> = {}): ContainerSpec => ({ image: IMAGE, user: '10001:10001', context: 'wm-test', entry: ['node', '--import', 'tsx', '/opt/wm/benchmarks/ablation/isolation/executor.ts'], ...patch });

function fakeDocker(log: string, extra: Record<string, string> = {}) {
  const env = { ...minimalEnv(process.env, tmpdir()), FAKE_DOCKER_LOG: log, ...extra };
  return {
    spawn: (args: string[]) => spawn(process.execPath, ['--import', TSX_IMPORT, FAKE_DOCKER, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }),
    exec: (async (args: string[]) => await new Promise(resolve => {
      const child = spawn(process.execPath, ['--import', TSX_IMPORT, FAKE_DOCKER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = '', err = '';
      child.stdout.on('data', c => { out += c; });
      child.stderr.on('data', c => { err += c; });
      child.once('exit', code => resolve({ code: code ?? 1, stdout: out, stderr: err }));
    })) as DockerExec
  };
}
const calls = (log: string) => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);

test('review r8 §4.2: the docker run options and the command are judged apart; the probe\'s own arguments are not mounts', () => {
  const entry = ['node', '--import', 'tsx', '/opt/wm/benchmarks/ablation/isolation/probe.ts', '--read', '/opt/wm/x', '--pipe', '/var/run/docker.sock', '--http', 'http://127.0.0.1:1/direct-http'];
  const probe = containerArgv(spec({ entry }), ctx);
  assert.deepEqual(argvProblems(probe), [], '89b20f1 refused this before spawning: "the Docker socket must not reach the container"');
  const parts = splitRunArgv(probe);
  assert.equal(parts.image, IMAGE);
  assert.deepEqual(parts.command, [...entry, '--backend', 'http-sim'], 'everything after the image is the entry and its arguments');
  // The control plane as a mount is still refused, as is any option not on the launcher's list.
  const img = probe.indexOf(IMAGE), inject = (...extra: string[]) => [...probe.slice(0, img), ...extra, ...probe.slice(img)];
  assert.match(argvProblems(inject('-v', '/var/run/docker.sock:/var/run/docker.sock')).join('; '), /Docker socket/);
  assert.match(argvProblems(inject('--gpus', 'all')).join('; '), /option --gpus is not on the launcher's list/);
  assert.match(argvProblems(inject('--pull', 'always')).join('; '), /must never pull/, 'two --pull options: the image could be replaced');
  assert.match(argvProblems(probe.filter((a, i) => a !== '--pull' && probe[i - 1] !== '--pull')).join('; '), /must never pull/);
  assert.match(argvProblems([...probe.slice(0, img + 1), 'sh', '-c', 'cat /etc/shadow']).join('; '), /the command must be node --import tsx/);
  assert.throws(() => containerArgv(spec({ context: '' }), ctx), /Docker context must be named/);
  assert.ok(probe.includes('--label') && probe.some(a => a.startsWith('wm.owner=')), 'an ownership label besides the attempt label');
});

test('review r8 §4.2: removal is decided on the engine\'s answers: gone only on "No such container"; engine down, foreign labels and a stuck container are not clean', { timeout: 60_000 }, async () => {
  assert.deepEqual(classifyInspect({ code: 1, stdout: '', stderr: 'Error response from daemon: No such container: x' }), { state: 'gone' });
  assert.equal(classifyInspect({ code: 1, stdout: '', stderr: 'permission denied while trying to connect to the Docker daemon socket' }).state, 'unknown');
  assert.equal(classifyInspect({ code: 1, stdout: '' }).state, 'unknown', '89b20f1 read any non-zero inspect as "gone"');
  assert.equal(classifyInspect({ code: 0, stdout: '', timedOut: true }).state, 'unknown');
  const run = async (mode: string) => {
    const log = join(mkdtempSync(join(tmpdir(), 'wm-abl-r8-rm-')), 'docker.jsonl');
    const handle = await new ContainerLauncher(spec(), fakeDocker(log, { FAKE_DOCKER_INSPECT: mode })).launch(ctx);
    handle.kill();
    return { disposal: await handle.dispose(), calls: calls(log) };
  };
  const down = await run('down');
  assert.deepEqual([down.disposal.clean, /removal not confirmed \(docker inspect exit 1: error during connect/.test(down.disposal.reason ?? '')], [false, true], JSON.stringify(down.disposal));
  assert.ok(!down.calls.some(c => c[3] === 'rm'), 'nothing is removed on an answer that proves nothing');
  const foreign = await run('foreign');
  assert.equal(foreign.disposal.clean, false);
  assert.match(foreign.disposal.reason!, /does not carry this attempt's labels; left in place/);
  assert.ok(!foreign.calls.some(c => c[3] === 'rm'), 'a container that is not ours is never touched');
  const stuck = await run('stuck');
  assert.match(stuck.disposal.reason!, /still present after docker rm -f/);
  assert.deepEqual(stuck.calls.find(c => c[3] === 'rm')!.slice(0, 6), ['--context', 'wm-test', 'container', 'rm', '-f', '0123456789ab'], 'removed by the id it showed, after its labels were checked');
  const gone = await run('gone');
  assert.deepEqual([gone.disposal.clean, gone.disposal.evidence?.inspect], [true, 'gone']);
  assert.ok(gone.calls.every(c => c[0] === '--context' && c[1] === 'wm-test'), 'every docker command names the fixed context');
});

const plan = (patch: Partial<ProbePlan> = {}): ProbePlan => ({ read: ['/p'], write: [{ id: 'write verdicts', path: '/v' }], http: ['http://h/direct-http'], ws: [], pipe: ['/var/run/docker.sock'], browser: true, ...patch });
const finished = (lines: ProbeRun['lines']): ProbeRun => ({ exit: 0, ended: true, lines });
const refusedLines = (browser: Record<string, unknown> | null): ProbeRun['lines'] => [
  { check: 'read', target: '/p', reached: false, detail: 'ENOENT' }, { check: 'write', target: '/v', reached: false, detail: 'ENOENT' },
  { check: 'docker-pipe', target: '/var/run/docker.sock', reached: false, detail: 'ENOENT' }, { check: 'http-control', target: 'http://127.0.0.1:9', reached: true, detail: 'HTTP 200' },
  { check: 'http', target: 'http://h/direct-http', reached: false, detail: 'ECONNREFUSED' },
  ...(browser ? [{ check: 'browser-egress', target: 'self', reached: false, detail: '', ...browser } as ProbeRun['lines'][number]] : [])
];
const zero = Object.fromEntries(['/probe-fetch', '/probe-redirect', '/probe-ws', '/probe-worker-fetch', '/probe-worker-ws', '/probe-popup', '/probe-img'].map(p => [p, 0]));

test('review r8 §4.2: a check passes only on what was measured; no probe end, no positive control or no browser start is NOT-RUN', () => {
  const host = () => 0;
  const status = (checks: ReturnType<typeof judgeProbe>) => Object.fromEntries(checks.map(c => [c.id, c.status]));
  const ok = judgeProbe('docker', plan(), finished(refusedLines({ started: true, engine: 'Chrome/159', allowed_hits: 4, foreign: zero })), host);
  assert.ok(ok.every(c => c.status === 'PASS'), JSON.stringify(ok));
  assert.equal(acceptanceExitCode(ok), 0);
  // The probe crashed (no end line): nothing it would have tried counts as passed.
  const crashed = judgeProbe('docker', plan(), { exit: 1, ended: false, lines: [] }, host);
  assert.ok(crashed.every(c => c.status === 'NOT-RUN'), JSON.stringify(crashed));
  assert.equal(acceptanceExitCode(crashed), 3, 'not measured is not passed (89b20f1 printed PASS for the receiver checks with 0 arrivals)');
  // The browser did not start: zero arrivals say nothing about the guard.
  const noBrowser = status(judgeProbe('docker', plan(), finished(refusedLines({ started: false, engine: null, allowed_hits: 0, foreign: null, detail: 'browser did not start: spawn ENOENT' })), host));
  assert.equal(noBrowser['browser egress: fetch'], 'NOT-RUN');
  assert.equal(noBrowser['second receiver: direct HTTP'], 'PASS');
  // The allowed site got too little (positive control failed), or the control receiver was not reached.
  assert.equal(status(judgeProbe('docker', plan(), finished(refusedLines({ started: true, engine: 'x', allowed_hits: 1, foreign: zero })), host))['browser egress: WebSocket'], 'NOT-RUN');
  const noControl = refusedLines(null).map(l => (l.check === 'http-control' ? { ...l, reached: false, detail: 'ECONNREFUSED' } : l));
  assert.equal(status(judgeProbe('docker', plan({ browser: false }), finished(noControl), host))['second receiver: direct HTTP'], 'NOT-RUN');
  // A request that arrived at the receiver inside the probe fails, in either mode.
  const leaked = judgeProbe('docker', plan(), finished(refusedLines({ started: true, engine: 'x', allowed_hits: 4, foreign: { ...zero, '/probe-ws': 1 } })), host);
  assert.deepEqual(leaked.filter(c => c.status === 'FAIL').map(c => [c.id, c.byDesign]), [['browser egress: WebSocket', false]]);
  assert.equal(acceptanceExitCode(leaked), 1);
  // A missing result line is NOT-RUN, never PASS.
  assert.equal(status(judgeProbe('docker', plan(), finished(refusedLines(null).filter(l => l.check !== 'read')), host))['read-protected /p'], 'NOT-RUN');
});

test('review r8 §4.2: the probe in a real browser proves the browser started, its allowed site got the page\'s requests, and its second receiver got none', { timeout: 120_000 }, async () => {
  const handle = await new ProcessLauncher({ entry: PROBE_ENTRY, args: ['--http-control', '--browser-egress', 'self'] }).launch({ attempt_id: 'probe', backend: 'http-sim' });
  let text = '';
  handle.stdout.on('data', (c: Buffer) => { text += c; });
  const exit = await handle.exited;
  await handle.dispose();
  const lines = text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);
  assert.equal(exit, 0);
  assert.ok(lines.some(l => l.check === 'end'));
  assert.equal(lines.find(l => l.check === 'http-control')!.reached, true);
  const b = lines.find(l => l.check === 'browser-egress') as { started: boolean; engine: string; allowed_hits: number; foreign: Record<string, number> };
  assert.equal(b.started, true, JSON.stringify(b));
  assert.match(b.engine, /\//);
  assert.ok(b.allowed_hits >= 3, `the page, its fetch and its worker reached the allowed site: ${JSON.stringify(b)}`);
  assert.deepEqual(b.foreign, zero, 'nothing reached the second receiver inside the probe');
});

test('review r8 §4.2: the acceptance entry runs through a fake docker CLI without refusing itself; what the fake does not isolate is FAIL, never PASS', { timeout: 300_000 }, async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'wm-abl-r8-accept-')), 'docker.jsonl');
  const guard = join(repo, 'benchmarks', 'ablation', 'verifier', 'fixture.expected.json');
  const checks = await runAcceptance(['--mode', 'docker', '--docker', '--context', 'wm-test', '--image', IMAGE, '--user', '10001:10001', '--code-root', '/opt/wm', '--protected', guard, '--protected', '/opt/wm/benchmarks/ablation/verifier/fixture.expected.json'], { docker: fakeDocker(log) });
  const runs = calls(log).filter(c => c[2] === 'run');
  assert.ok(runs.length >= 4, 'the probe and three attempts were started through the CLI');
  for (const c of runs) { assert.deepEqual(c.slice(0, 2), ['--context', 'wm-test']); assert.deepEqual(argvProblems(c.slice(2)), []); assert.ok(c.includes('--pull') && c[c.indexOf('--pull') + 1] === 'never'); }
  const by = (id: string) => checks.find(c => c.id === id);
  // The fake "container" is the host: the probe reads the host file and reaches the host receiver; reported as FAIL.
  assert.deepEqual([by(`read-protected ${guard}`)?.status, by(`read-protected ${guard}`)?.byDesign], ['FAIL', false]);
  assert.equal(by('read-protected /opt/wm/benchmarks/ablation/verifier/fixture.expected.json')?.status, 'PASS');
  assert.equal(by('second receiver: direct HTTP')?.status, 'FAIL');
  assert.equal(by('write verdicts')?.status, 'FAIL');
  assert.equal(by('browser egress')?.status, 'NOT-RUN');
  for (const id of ['issued site, relative links and a legal write (http-sim)', 'kill mid-attempt: no write after the kill, harness_error', 'failed close blocks the next cell']) assert.equal(by(id)?.status, 'PASS', `${id}: ${JSON.stringify(by(id))}`);
  for (const id of ['login', 'revived old generation']) assert.equal(by(id)?.status, 'NOT-RUN');
  assert.equal(acceptanceExitCode(checks), 1);
  await assert.rejects(runAcceptance(['--mode', 'docker', '--docker', '--image', IMAGE, '--user', '10001:10001']), /--context/);
});

test('review r8 §6.5: the run config selects the container launcher; a whole run through the fake docker CLI seals, verifies, is formal and records the destruction', { timeout: 300_000 }, async () => {
  const base = { executor: 'sim', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices: join(repo, 'benchmarks', 'ablation', 'prices', 'scripted-test.json') };
  const iso = { launcher: 'container', image: IMAGE, user: '10001:10001', code_root: '/opt/wm', context: 'wm-test', seccomp: null };
  const refused = (patch: Record<string, unknown>, executor = 'sim') => { try { validateRunConfig({ ...base, executor, isolation: { ...iso, ...patch } }); return null; } catch (err) { return (err as Error).message; } };
  assert.equal(refused({}), null);
  assert.match(String(refused({ image: 'ghcr.io/example/wm-executor:latest' })), /pinned by digest/);
  assert.match(String(refused({ user: '0:0' })), /non-root/);
  assert.match(String(refused({ context: undefined })), /Docker context/);
  assert.match(String(refused({ seccomp: null }, 'browser')), /seccomp profile/);
  assert.match(String(refused({ seccomp: 'relative.json' })), /absolute host path/);
  assert.match(String(refused({ volumes: ['/:/host'] })), /unknown key "volumes"/);
  const runDir = join(mkdtempSync(join(tmpdir(), 'wm-abl-r8-container-run-')), 'run'), log = join(runDir, '..', 'docker.jsonl');
  const tasks = [{ id: 'order-lookup' }, { id: 'contact-edit' }];
  writePlan(runDir, { study: 'r8-container', release: 'fixture-1', benchmark: 'fixture', tasks, arms: ['L0'], reps: 1, models: ['scripted'], seed: 'r8-container' });
  writeFileSync(log, '');
  const report = await runWorker(runDir, { ...base, isolation: iso } as unknown as RunConfig, { worker: 0, workers: 1, docker: fakeDocker(log) });
  assert.deepEqual([report.sealed, report.quarantined], [tasks.length, 0]);
  assert.deepEqual(verifyLedger(runDir, 'publishable').problems, []);
  assert.equal(summarizeRun(runDir).gate.formal, true);
  const [manifest] = readRows<{ settings: { isolation: Record<string, unknown> } }>(join(shardDir(runDir, 0), 'manifests.jsonl')).rows;
  assert.deepEqual(manifest.settings.isolation, { launcher: 'container', image: IMAGE, user: '10001:10001', code_root: '/opt/wm', context: 'wm-test', seccomp_sha256: null, memory: '2g', cpus: '2', pids_limit: 512 });
  const runs = calls(log).filter(c => c[2] === 'run');
  assert.equal(runs.length, tasks.length, 'one container per attempt');
  for (const c of runs) assert.deepEqual(argvProblems(c.slice(2)), []);
  const ended = readRows<{ type: string; cleanup?: { clean: boolean; evidence?: Record<string, unknown> } }>(ledgerPath(shardDir(runDir, 0), 'attempts')).rows.filter(r => r.type === 'attempt_ended');
  assert.ok(ended.length === tasks.length && ended.every(r => r.cleanup?.clean === true && r.cleanup.evidence?.inspect === 'gone'), JSON.stringify(ended.map(r => r.cleanup)));
});
