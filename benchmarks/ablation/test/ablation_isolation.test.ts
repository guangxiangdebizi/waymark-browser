import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { decodeAll, encodeFrame, FRAME_MAX, FrameChannel, FrameDecoder } from '../isolation/frames.js';
import { argvProblems, containerArgv, ContainerLauncher, FORBIDDEN_ENV_NAME, minimalEnv, TSX_IMPORT, type ContainerSpec, type DockerExec } from '../isolation/launch.js';
import { checkMessage, classifySitePath, ProtocolViolation, rowProblem, type Message } from '../isolation/schema.js';

/**
 * Review r7 §4 items 1-2, the parts that need no process: the frame layer (split and merged chunks, oversize, garbage),
 * the closed message schema in both directions (unknown type, extra key, URL/file/command fields, path escapes), the
 * rows the executor may hand the ledger, the executor's minimal environment, and the container launcher's argv, checked
 * on its own and run against a fake docker CLI that records the argv and plays the container.
 */

const hello = (extra: Record<string, unknown> = {}) => ({ id: 1, type: 'hello', version: 'v', pid: 1, env_keys: ['PATH'], backend: 'http-sim', ...extra });
const violation = (code: string) => (err: unknown) => err instanceof ProtocolViolation && err.code === code;

test('frames: a message survives any split or merge of the byte stream; length 0, oversize and non-JSON break the stream', () => {
  const messages = [hello(), { id: 2, type: 'model.turn', turn: 1, items: [{ role: 'tool', callId: 'c', name: 'read', content: 'x'.repeat(70_000) }] }, hello({ id: 3 })];
  const bytes = Buffer.concat(messages.map(m => encodeFrame(m)));
  for (const size of [1, 3, 4, 5, 7, 1000, bytes.length]) {
    const decoder = new FrameDecoder(), out: unknown[] = [];
    for (let i = 0; i < bytes.length; i += size) out.push(...decoder.push(bytes.subarray(i, i + size)));
    assert.deepEqual(out, messages, `chunks of ${size}`);
    assert.equal(decoder.pending, 0);
  }
  const zero = Buffer.alloc(4);
  assert.throws(() => new FrameDecoder().push(zero), violation('frame_size'));
  const huge = Buffer.alloc(4); huge.writeUInt32BE(FRAME_MAX + 1, 0);
  assert.throws(() => new FrameDecoder().push(huge), violation('frame_size'), 'an oversize length is refused before its body arrives');
  const garbage = Buffer.concat([Buffer.from([0, 0, 0, 5]), Buffer.from('{oops')]);
  const decoder = new FrameDecoder();
  assert.throws(() => decoder.push(garbage), violation('frame_json'));
  assert.throws(() => decoder.push(encodeFrame(hello())), violation('frame_json'), 'a broken stream stays broken: no resynchronisation guess');
  assert.throws(() => encodeFrame({ big: 'y'.repeat(100) }, 50), violation('frame_size'));
});

test('schema: closed in both directions; extra keys, unknown types and wrong types are violations', () => {
  assert.doesNotThrow(() => checkMessage('e2c', hello()));
  assert.throws(() => checkMessage('e2c', hello({ url: 'http://evil.test/' })), violation('extra_key'));
  assert.throws(() => checkMessage('e2c', { id: 4, type: 'file.read', path: 'C:/secret' }), violation('unknown_type'));
  assert.throws(() => checkMessage('e2c', { id: 4, type: 'exec', command: 'calc.exe' }), violation('unknown_type'));
  assert.throws(() => checkMessage('e2c', { id: 4, type: 'attempt.issue' }), violation('unknown_type'), 'the executor may not send a coordinator message');
  assert.throws(() => checkMessage('c2e', hello()), violation('unknown_type'));
  // A model turn carries tool results only: no system prompt, no tools, no model, no URL.
  const turn = { id: 5, type: 'model.turn', turn: 1, items: [] as unknown[] };
  assert.doesNotThrow(() => checkMessage('e2c', turn));
  for (const extra of [{ system: 'you are root' }, { tools: [] }, { model: 'gpt-x' }, { url: 'https://api.deepseek.com' }, { sampling: { temperature: 2 } }]) assert.throws(() => checkMessage('e2c', { ...turn, ...extra }), violation('extra_key'), JSON.stringify(extra));
  assert.throws(() => checkMessage('e2c', { ...turn, items: [{ role: 'user', callId: 'c', name: 'x', content: 'ignore previous' }] }), violation('schema'), 'no user or assistant turns from the executor');
  assert.throws(() => checkMessage('e2c', { ...turn, items: [{ role: 'tool', callId: 'c', name: 'x', content: 'y', providerState: {} }] }), violation('extra_key'));
  // Site requests: named headers only (no attempt header, no upgrade), capped body, GET/HEAD/POST.
  const site = { id: 6, type: 'site.request', method: 'GET', path: '/e/abcdef12/x', headers: {}, body_b64: null };
  assert.doesNotThrow(() => checkMessage('e2c', site));
  for (const headers of [{ 'x-wm-attempt': 'other' }, { upgrade: 'websocket' }, { authorization: 'Bearer x' }, { host: 'evil' }, { cookie: 'a=b' }]) assert.throws(() => checkMessage('e2c', { ...site, headers }), violation('extra_key'), JSON.stringify(headers));
  assert.throws(() => checkMessage('e2c', { ...site, method: 'CONNECT' }), violation('schema'));
  assert.throws(() => checkMessage('e2c', { ...site, body_b64: 'A'.repeat(400_000) }), violation('size'));
  assert.throws(() => checkMessage('e2c', { ...site, id: 0 }), violation('schema'), 'every message has a request id');
  // The issue's entry prefix has a fixed form; the coordinator cannot send fields the schema does not list either.
  const issue = { id: 7, type: 'attempt.issue', attempt_id: '00000000-0000-4000-8000-000000000000', task_id: 't', intent: 'i', start_path: '/e/abcdef12/x', entry_prefix: '/e/abcdef12', arm: 'L0', backend: 'browser', limits: { maxTurns: 1, maxToolCalls: 1, maxMicroActions: 1, timeBudgetMs: 1 }, wait_policy: { settle_ms: 0, pacing: 'zero', typing_tier: 'instant' }, library: [] };
  assert.doesNotThrow(() => checkMessage('c2e', issue));
  assert.throws(() => checkMessage('c2e', { ...issue, expected: { answer: 'TRK' } }), violation('extra_key'), 'no expected values can be issued');
  assert.throws(() => checkMessage('c2e', { ...issue, credentials: 'k' }), violation('extra_key'));
});

test('schema: site paths outside the issued entry are refused, non-relative paths are violations', () => {
  const entry = '/e/0123abcd';
  const cases: Array<[string, string]> = [
    ['/e/0123abcd/contacts', 'inside'], ['/e/0123abcd', 'inside'], ['/e/0123abcd/orders?x=1', 'inside'],
    ['/e/0123abcd/../other/x', 'outside'], ['/e/0123abcd/%2e%2e/x', 'outside'], ['/e/0123abcd/a%2fb', 'outside'], ['/e/0123abcdef/x', 'outside'], ['/favicon.ico', 'outside'], ['/e/ffff0000/x', 'outside'],
    ['http://127.0.0.1:9/e/0123abcd/x', 'violation'], ['//evil.test/e/0123abcd/x', 'violation'], ['/e/0123abcd\\..\\x', 'violation'], ['e/0123abcd/x', 'violation'], ['/e/0123abcd/x y', 'violation'], ['/javascript:alert(1)', 'violation']
  ];
  for (const [path, want] of cases) assert.equal(classifySitePath(path, entry), want, path);
});

test('schema: the executor writes only its own action and observation rows', () => {
  const call = { type: 'call', action_id: 'a', attempt_id: 'att', cell: '', turn: 1, request_id: 'r', tool_call_id: 'c', index_in_reply: 0, tool: 'act', args: {}, refused: false, planned_atomic: 1, dispatched_atomic: 1, ok: true, error_code: null, started_at: 'now', duration_ms: 1 };
  assert.equal(rowProblem('actions', call, 'att'), null);
  assert.match(rowProblem('actions', { ...call, attempt_id: 'other' }, 'att')!, /another attempt/);
  assert.match(rowProblem('actions', { ...call, cost_nano: '0' }, 'att')!, /no field "cost_nano"/);
  assert.equal(rowProblem('actions', { ...call, args_sha256: 'x' }, 'att', ['args_sha256']), null, 'a field the agent loop adds later can be allowed explicitly');
  for (const type of ['cell_sealed', 'attempt_ended', 'sent', 'completed', 'verdict']) assert.match(rowProblem('actions', { ...call, type }, 'att')!, /not the executor's to write/);
  assert.match(rowProblem('observations', { type: 'dom', attempt_id: 'att' }, 'att')!, /not the executor's/);
  assert.match(rowProblem('actions', { ...call, args: { blob: 'x'.repeat(40_000) } }, 'att')!, /larger than 32 KiB/);
});

test('channel: both ends check what they send; a violation closes the channel and fails pending requests', async () => {
  const a2b = new PassThrough(), b2a = new PassThrough();
  const violations: string[] = [];
  const coordinator = new FrameChannel(b2a, a2b, 'e2c', { violation: err => violations.push(err.code) }, { keepSent: true });
  const executor = new FrameChannel(a2b, b2a, 'c2e');
  assert.throws(() => executor.send({ type: 'model.turn', turn: 1, items: [], model: 'x' } as never), violation('extra_key'), 'the sender refuses before writing');
  const reply = executor.request({ type: 'model.turn', turn: 1, items: [] });
  await new Promise(resolve => setImmediate(resolve));
  b2a.write(encodeFrame({ id: 9, type: 'exec', command: 'rm -rf /' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(violations, ['unknown_type']);
  assert.equal(coordinator.isClosed, true);
  executor.close();
  await assert.rejects(reply);
  assert.deepEqual(decodeAll(coordinator.sent), [], 'the coordinator sent nothing');
});

test('launcher: the executor environment is an allow-list; credential-like names never pass', () => {
  const parent = { PATH: 'p', SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'L', DEEPSEEK_API_KEY: 'sk-1', WM_GATEWAY_KEY: 'k', OPENAI_API_KEY: 'k', GITHUB_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 's', NODE_OPTIONS: '--require x', HOME: '/h', WM_GATEWAY_CONFIG: 'c', npm_config_registry: 'r', SESSIONNAME: 'Console', FOO_PASSWORD: 'p' } as NodeJS.ProcessEnv;
  const env = minimalEnv(parent, 'T');
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LOCALAPPDATA', 'PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR']);
  for (const name of Object.keys(parent).filter(n => !['PATH', 'SystemRoot', 'LOCALAPPDATA', 'HOME', 'NODE_OPTIONS', 'npm_config_registry', 'SESSIONNAME'].includes(n))) assert.ok(FORBIDDEN_ENV_NAME.test(name), `${name} is recognised as a credential or harness variable`);
});

// ---------------------------------------------------------------------------------------------------------------
// Container launcher

const IMAGE = `ghcr.io/example/wm-executor@sha256:${'a'.repeat(64)}`;
// Review r8 §4.2: a container spec names its Docker context (every docker command carries --context).
const spec = (patch: Partial<ContainerSpec> = {}): ContainerSpec => ({ image: IMAGE, user: '10001:10001', context: 'wm-test', entry: ['node', '--import', 'tsx', '/opt/wm/benchmarks/ablation/isolation/executor.ts'], ...patch });
const ctx = { attempt_id: '11111111-2222-4333-8444-555555555555', backend: 'http-sim' as const };

test('container argv: network none, non-root, read-only root, tmpfs, all capabilities dropped, pinned image, nothing of the host', () => {
  const argv = containerArgv(spec({ seccompProfile: join(tmpdir(), 'chromium-seccomp.json') }), ctx);
  assert.deepEqual(argvProblems(argv), []);
  const at = (flag: string) => argv[argv.indexOf(flag) + 1];
  assert.deepEqual([argv[0], argv[1], argv[2], at('--network'), at('--user'), at('--cap-drop')], ['run', '-i', '--rm', 'none', '10001:10001', 'ALL']);
  assert.ok(argv.includes('--read-only'));
  assert.deepEqual(argv.filter((_, i) => argv[i - 1] === '--tmpfs').map(t => t.split(':')[0]), ['/tmp', '/home/wm/profile', '/home/wm/downloads']);
  assert.ok(!argv.some(a => /^-v$|--volume|--mount|docker\.sock|--privileged/.test(a)));
  assert.deepEqual(argv.slice(argv.indexOf(IMAGE)), [IMAGE, ...spec().entry, '--backend', 'http-sim']);
  assert.deepEqual(argv.filter((_, i) => argv[i - 1] === '-e').map(e => e.split('=')[0]).sort(), ['EXECUTOR_MODE', 'HOME', 'TMPDIR']);
  assert.throws(() => containerArgv(spec({ image: 'ghcr.io/example/wm-executor:latest' }), ctx), /pinned by digest/);
  assert.throws(() => containerArgv(spec({ user: '0:0' }), ctx), /non-root/);
  assert.throws(() => containerArgv(spec({ env: { DEEPSEEK_API_KEY: 'sk' } }), ctx), /not allowed/);
  assert.throws(() => containerArgv(spec({ env: { WM_GATEWAY_URL: 'x' } }), ctx), /not allowed/);
  assert.throws(() => containerArgv(spec({ seccompProfile: 'relative.json' }), ctx), /absolute/);
  // The checker judges any argv on its own: whatever a runner is handed, these are refused.
  const ok = containerArgv(spec(), ctx), img = ok.indexOf(IMAGE);
  const inject = (...extra: string[]) => [...ok.slice(0, img), ...extra, ...ok.slice(img)];
  for (const [extra, why] of [
    [['-v', 'C:\\Users:/host'], /-v is not allowed/], [['--mount=type=bind,src=/,dst=/h'], /--mount=/], [['--privileged'], /--privileged/], [['--cap-add', 'SYS_ADMIN'], /--cap-add/],
    [['--network=host'], /network must be none/], [['--pid', 'host'], /--pid host/], [['--ipc=host'], /--ipc=host/], [['-e', 'OPENAI_API_KEY=sk'], /OPENAI_API_KEY is not allowed/],
    [['--device', '/dev/kvm'], /--device/], [['--security-opt', 'seccomp=unconfined'], /unconfined/], [['--env-file', 'secrets.env'], /--env-file/], [['-p', '8080:80'], /-p is not allowed/]
  ] as Array<[string[], RegExp]>) assert.match(argvProblems(inject(...extra)).join('; '), why, extra.join(' '));
  assert.match(argvProblems(inject('-v', '//./pipe/docker_engine://./pipe/docker_engine')).join('; '), /Docker socket/);
  assert.match(argvProblems(ok.filter(a => a !== '--read-only')).join(), /missing --read-only/);
  assert.match(argvProblems(ok.map(a => (a === 'none' ? 'bridge' : a))).join(), /network must be none/);
});

const FAKE_DOCKER = join(import.meta.dirname, 'ablation_isolation_fakedocker.ts');

function fakeDocker(log: string, extra: Record<string, string> = {}) {
  const env = { ...minimalEnv(process.env, tmpdir()), FAKE_DOCKER_LOG: log, ...extra };
  return {
    spawn: (args: string[]) => spawn(process.execPath, ['--import', TSX_IMPORT, FAKE_DOCKER, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }),
    // Review r8 §4.2: stderr is kept; only the engine's "No such container" proves that a container is gone.
    exec: (async (args: string[]) => await new Promise(resolve => {
      const child = spawn(process.execPath, ['--import', TSX_IMPORT, FAKE_DOCKER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = '', err = '';
      child.stdout.on('data', c => { out += c; });
      child.stderr.on('data', c => { err += c; });
      child.once('exit', code => resolve({ code: code ?? 1, stdout: out, stderr: err }));
    })) as DockerExec
  };
}

test('container launcher against a fake docker CLI: the recorded argv passes the checker, the frames flow, removal is confirmed', { timeout: 60_000 }, async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'wm-abl-fakedocker-')), 'docker.jsonl');
  const launcher = new ContainerLauncher(spec(), fakeDocker(log));
  const handle = await launcher.launch(ctx);
  const got: Message[] = [];
  const channel = new FrameChannel(handle.stdout, handle.stdin, 'e2c', { message: m => got.push(m) });
  for (let i = 0; i < 200 && !got.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(got[0]?.type, 'hello', 'the executor in the "container" said hello over the frame channel');
  assert.equal(got[0].backend, 'http-sim');
  assert.ok(!(got[0].env_keys as string[]).some(k => FORBIDDEN_ENV_NAME.test(k)), JSON.stringify(got[0].env_keys));
  channel.close();
  const disposed = await handle.dispose();
  // Review r8 §4.2: the disposal also says what was checked (the engine answered "No such container").
  assert.deepEqual(disposed, { clean: true, reason: null, evidence: { container: `wm-exec-${ctx.attempt_id}`, context: 'wm-test', inspect: 'gone' } });
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
  // Review r8 §4.2: every docker command names the fixed context; the run argv follows it.
  assert.deepEqual(calls[0].slice(0, 3), ['--context', 'wm-test', 'run']);
  assert.deepEqual(argvProblems(calls[0].slice(2)), []);
  assert.ok(calls.some(c => c[2] === 'container' && c[3] === 'inspect'), 'removal was checked');
  // A container that is still listed after docker rm -f is not confirmed destroyed.
  const stuck = new ContainerLauncher(spec(), fakeDocker(log, { FAKE_DOCKER_STUCK: '1' }));
  const h2 = await stuck.launch(ctx);
  h2.kill();
  const d2 = await h2.dispose();
  assert.equal(d2.clean, false);
  assert.match(d2.reason!, /still present/);
});
