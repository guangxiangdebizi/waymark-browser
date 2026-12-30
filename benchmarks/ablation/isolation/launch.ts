import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

/**
 * How the executor (agent loop + browser) is started apart from the coordinator (review r7 §4 items 1-2).
 *
 * ProcessLauncher (works today, weaker): a separate Node child with an explicit minimal environment (no variable whose
 * name looks like a credential, nothing WM_*, DEEPSEEK*, OPENAI*, ...), its own empty temporary working directory, and
 * stdin/stdout as the only channel (stderr for diagnostics). It stops: credentials in the environment, the coordinator's
 * memory (provider objects, the full transcript with provider state, the expected states the verifier process loads),
 * accidental use of the ledger, the environment or the verifier through in-process objects. It does NOT stop, because the
 * child runs as the same OS user in the same network namespace: reading any file that user can read (the run
 * directory, the verifier's expected-state file, the repository, the parent's temporary files), writing any file that user
 * can write (the verdicts and the environment journal included), opening any loopback or host port (the lease's own
 * origin directly, bypassing the tunnel; other local services) or the internet, signalling the parent's processes, or
 * reaching Docker if the user may. benchmarks/ablation/test/ablation_isolation*.test.ts and acceptance.ts --mode process show these.
 *
 * ContainerLauncher (written, tested against a fake docker CLI; not run here): one disposable container per attempt,
 * `docker --context <fixed> run -i --rm --pull never --network none` (only the container's own loopback: the browser
 * reaches the site through the in-container forwarder and the stdio tunnel), a non-root numeric user, read-only root,
 * tmpfs for /tmp, the browser profile and downloads, all capabilities dropped, no-new-privileges, pid/memory/cpu limits,
 * a pinned image digest, no host mount, no Docker socket, an allow-listed environment, the attempt and an ownership
 * label. Review r8 §4.2: the options before the image are checked against a closed list and the command after it
 * against the two fixed entries, apart; removal is decided on the engine's answers ("No such container", or this
 * attempt's labels then removal by id and a second check), never on a non-zero exit. It does not stop someone who
 * controls the host or the Docker daemon, and it does not prove that what the executor reports it observed is true
 * (review r7 §4 boundary). The Linux Chromium sandbox (src/browser/engine/stealthChromium.ts disables it) is not
 * changed here.
 */

export type Backend = 'browser' | 'http-sim';

export interface ExecutorHandle {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly pid: number | null;
  readonly exited: Promise<number | null>;
  /** Kills the executor (its process tree) at once. */
  kill(): void;
  /**
   * Ends the executor and confirms it is gone; clean false when that cannot be confirmed. evidence: what was checked
   * (review r8 §4.2: the destruction result goes into the attempt's own evidence, not only into the next cell's gate).
   */
  dispose(): Promise<Disposal>;
}

export interface Disposal { clean: boolean; reason: string | null; evidence?: Record<string, unknown> }

export interface Launcher {
  readonly kind: 'process' | 'container' | 'in-memory';
  launch(ctx: { attempt_id: string; backend: Backend }): Promise<ExecutorHandle>;
}

/** Environment variable names that look like credentials or harness configuration; never passed to an executor. */
export const FORBIDDEN_ENV_NAME = /(KEY|TOKEN|SECRET|PASSW|CREDENTIAL|COOKIE|SESSION|AUTH)|^(WM_|DEEPSEEK|OPENAI|ANTHROPIC|AWS_|AZURE_|GOOGLE_|GH_|GITHUB_|NPM_CONFIG_|DOCKER_|SSH_)/i;

/** What a Windows or POSIX Node process and a Chromium need to start; nothing else is passed. */
const ENV_ALLOW = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'HOME', 'LANG', 'TZ'];

/** The executor's environment: the allow-list above (credential-like names dropped even if listed), temp dirs set to its own. */
export function minimalEnv(parent: NodeJS.ProcessEnv, tmp: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined || !ENV_ALLOW.includes(name.toUpperCase()) || FORBIDDEN_ENV_NAME.test(name)) continue;
    out[name] = value;
  }
  out.TEMP = tmp; out.TMP = tmp; out.TMPDIR = tmp;
  return out;
}

const here = fileURLToPath(new URL('.', import.meta.url));
export const EXECUTOR_ENTRY = join(here, 'executor.ts');
export const PROBE_ENTRY = join(here, 'probe.ts');
/** The tsx loader as a file URL, so the child does not resolve it from its (empty) working directory. */
export const TSX_IMPORT = import.meta.resolve('tsx');

function treeKill(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { child.kill('SIGKILL'); } }
  else child.kill('SIGKILL');
}

function handleOf(child: ChildProcess, cleanup: () => Disposal | Promise<Disposal>, kill: () => void = () => treeKill(child)): ExecutorHandle {
  const exited = new Promise<number | null>(resolve => { if (child.exitCode !== null) resolve(child.exitCode); else child.once('exit', code => resolve(code)); });
  child.stdin?.on('error', () => undefined);
  return {
    stdin: child.stdin!, stdout: child.stdout!, stderr: child.stderr!, pid: child.pid ?? null, exited,
    kill,
    dispose: async () => {
      child.stdin?.end();
      const gone = await Promise.race([exited.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 10_000).unref())]);
      if (!gone) kill();
      const confirmed = gone || await Promise.race([exited.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5_000).unref())]);
      const after = await cleanup();
      return confirmed ? after : { ...after, clean: false, reason: 'the executor process did not exit' };
    }
  };
}

/**
 * Review r8 §4.2: the result is the attempt's evidence now, so a lock the dying browser still holds on a temp file (EBUSY on
 * Windows) is waited out before the removal is called unconfirmed, which ends the session. A busy computer was seen to need
 * more than the 11 s this had at first. Nothing else waits meanwhile: a blocking wait would stop every other lane as well.
 */
export async function removeWorkingDirectory(cwd: string, waitMs = 60_000): Promise<Disposal> {
  for (const until = performance.now() + waitMs; ;) {
    try { await rm(cwd, { recursive: true, force: true }); return { clean: true, reason: null, evidence: { working_directory: 'removed' } }; } catch (err) {
      if (performance.now() >= until) return { clean: false, reason: `its working directory could not be removed: ${(err as Error).message}`.slice(0, 200), evidence: { working_directory: 'left' } };
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

export interface ProcessLauncherOptions { entry?: string; args?: string[]; env?: NodeJS.ProcessEnv }

export class ProcessLauncher implements Launcher {
  readonly kind = 'process' as const;
  constructor(private readonly options: ProcessLauncherOptions = {}) {}

  async launch(ctx: { attempt_id: string; backend: Backend }): Promise<ExecutorHandle> {
    const cwd = mkdtempSync(join(tmpdir(), 'wm-exec-'));
    const child = spawn(process.execPath, ['--import', TSX_IMPORT, this.options.entry ?? EXECUTOR_ENTRY, '--backend', ctx.backend, ...(this.options.args ?? [])], { cwd, env: minimalEnv(this.options.env ?? process.env, cwd), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    return handleOf(child, () => removeWorkingDirectory(cwd));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Container launcher

export interface ContainerSpec {
  /** Pinned image: name@sha256:<64 hex>. */
  image: string;
  /** Numeric non-root user and group inside the container, e.g. "10001:10001". */
  user: string;
  /** Command inside the image (the executor entry); --backend is appended. */
  entry: string[];
  /** Review r8 §4.2: the Docker context every docker command names (--context), never the CLI's current default. */
  context: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  /** Absolute host path of a seccomp profile that lets Chromium keep its sandbox (read by the daemon, not mounted). */
  seccompProfile?: string | null;
  env?: Record<string, string>;
  labels?: Record<string, string>;
  /** Working directory inside the image (its copy of the code, with node_modules; read-only like the rest of the root). */
  workdir?: string;
}

/** Variables a container may get (no credential, no harness configuration). */
export const CONTAINER_ENV_ALLOW = ['HOME', 'LANG', 'TZ', 'NODE_ENV', 'EXECUTOR_MODE', 'TMPDIR'];
export const IMAGE_PIN = /^[a-z0-9][a-z0-9._\/-]*(?::[\w.-]+)?@sha256:[0-9a-f]{64}$/;
/** The only commands a container may run: node with tsx on the executor or the capability probe of the image's code copy. */
const ENTRY = /^\/[\w/.-]+\/benchmarks\/ablation\/isolation\/(executor|probe)\.ts$/;
const CONTEXT = /^[A-Za-z0-9._-]+$/;

/** docker run options this launcher writes (review r8 §4.2: structured options, a closed list). */
const VALUE_OPTIONS = new Set(['--name', '--network', '--user', '--tmpfs', '--workdir', '--cap-drop', '--security-opt', '--pids-limit', '--memory', '--cpus', '--ipc', '--label', '-e', '--env', '--pull']);
const BOOL_OPTIONS = new Set(['-i', '--rm', '--read-only']);
/** Options that are never allowed; parsed with their value so the image and the command are still found. */
const DENIED_VALUE = new Set(['-v', '--volume', '--mount', '--volumes-from', '--cap-add', '--device', '--add-host', '-p', '--publish', '--env-file', '--link', '--pid', '--uts', '--userns', '--cgroupns']);
const DENIED_BOOL = new Set(['--privileged', '-P', '--publish-all']);

/**
 * A docker run argv split into its parts: the options before the image (what docker acts on), the image, and the
 * command after it (arguments of our own entry inside the container, never docker options). Review r8 §4.2: the
 * acceptance probe's arguments (a path of the Docker control pipe it tries to reach) are the command, not a mount.
 * options: [flag, value, token as written] (value null for a boolean flag); unknown: flags outside every list.
 */
export function splitRunArgv(argv: readonly string[]): { options: Array<[string, string | null, string]>; image: string | null; command: string[]; unknown: string[] } {
  const options: Array<[string, string | null, string]> = [], unknown: string[] = [];
  let i = 1;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-')) break;
    const eq = a.indexOf('='), name = eq > 0 ? a.slice(0, eq) : a;
    if (BOOL_OPTIONS.has(a) || DENIED_BOOL.has(a)) { options.push([a, null, a]); continue; }
    if (VALUE_OPTIONS.has(name) || DENIED_VALUE.has(name)) { options.push(eq > 0 ? [name, a.slice(eq + 1), a] : [a, argv[++i] ?? null, a]); continue; }
    unknown.push(a);
    options.push([a, null, a]);
  }
  return { options, image: argv[i] ?? null, command: argv.slice(i + 1), unknown };
}

/** Problems of a complete `docker run` argv, judged on its own (the builder's output and any argv a runner is handed). */
export function argvProblems(argv: readonly string[]): string[] {
  const p: string[] = [];
  if (argv[0] !== 'run') p.push('not a docker run');
  const { options, image, command, unknown } = splitRunArgv(argv);
  for (const a of unknown) p.push(`option ${a} is not on the launcher's list: not allowed`);
  const all = (flag: string) => options.filter(([f]) => f === flag).map(([, v]) => v);
  const one = (flag: string) => { const v = all(flag); return v.length === 1 ? v[0] : undefined; };
  for (const flag of ['-i', '--rm', '--read-only']) if (!all(flag).length) p.push(`missing ${flag}`);
  if (one('--network') !== 'none' || options.some(([f]) => f === '--net')) p.push('the network must be none');
  if (one('--pull') !== 'never') p.push('docker run must never pull (--pull never: the image is the pinned local one)');
  if (!/^[1-9]\d*:[1-9]\d*$/.test(one('--user') ?? '')) p.push('a numeric non-root --user is required');
  if (one('--cap-drop') !== 'ALL') p.push('--cap-drop ALL is required');
  if (!all('--security-opt').includes('no-new-privileges')) p.push('--security-opt no-new-privileges is required');
  const refused = (flag: string, value: string | null, raw: string) => p.push(raw.includes('=') ? `${raw} is not allowed` : value === 'host' ? `${flag} host is not allowed` : `${flag} is not allowed`);
  for (const [flag, value, raw] of options) {
    if (DENIED_BOOL.has(flag) || DENIED_VALUE.has(flag) || (flag === '--ipc' && value !== 'private')) refused(flag, value, raw);
    if (/docker\.sock|docker_engine|\\\\\.\\pipe|\/\/\.\/pipe/i.test(`${flag} ${value ?? ''}`)) p.push('the Docker socket must not reach the container');
    if (flag === '--security-opt' && /unconfined/.test(value ?? '')) p.push(`--security-opt ${value} is not allowed`);
    if (flag === '-e' || flag === '--env') {
      const name = (value ?? '').split('=')[0];
      if (!(value ?? '').includes('=') || !CONTAINER_ENV_ALLOW.includes(name) || FORBIDDEN_ENV_NAME.test(name)) p.push(`environment variable ${name} is not allowed`);
    }
    if (flag === '--tmpfs' && !/^\/[\w/.-]+(:[\w=,.]+)?$/.test(value ?? '')) p.push(`tmpfs ${value} is not a container path`);
  }
  if (!image || !IMAGE_PIN.test(image)) p.push('the image must be pinned by digest (name@sha256:...)');
  if (!(command[0] === 'node' && command[1] === '--import' && command[2] === 'tsx' && ENTRY.test(command[3] ?? ''))) p.push('the command must be node --import tsx <code root>/benchmarks/ablation/isolation/executor.ts or probe.ts');
  return p;
}

/** Labels that name the attempt and this launch (review r8 §4.2: removal checks both before it touches a container). */
export const OWNER_LABELS = { attempt: 'wm.attempt', owner: 'wm.owner' } as const;

/** The `docker run` argv of one attempt's executor. Throws on any problem (nothing is started). */
export function containerArgv(spec: ContainerSpec, ctx: { attempt_id: string; backend: Backend }, owner = 'unset'): string[] {
  const env = spec.env ?? {};
  for (const name of Object.keys(env)) if (!CONTAINER_ENV_ALLOW.includes(name) || FORBIDDEN_ENV_NAME.test(name)) throw new Error(`container environment variable ${name} is not allowed`);
  if (spec.seccompProfile && !isAbsolute(spec.seccompProfile)) throw new Error('the seccomp profile must be an absolute host path');
  if (!IMAGE_PIN.test(spec.image)) throw new Error('the executor image must be pinned by digest (name@sha256:...)');
  if (!CONTEXT.test(spec.context ?? '')) throw new Error('a Docker context must be named (review r8 §4.2: never the CLI default)');
  if (spec.workdir !== undefined && !/^\/[\w/.-]+$/.test(spec.workdir)) throw new Error('the working directory must be an absolute path inside the image');
  const [uid, gid] = spec.user.split(':');
  const argv = [
    'run', '-i', '--rm', '--pull', 'never', '--name', `wm-exec-${ctx.attempt_id}`, '--network', 'none', '--user', spec.user, '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m,mode=1777',
    // The runtime makes its profile (and its downloads folder) under TMPDIR: both live in this tmpfs.
    '--tmpfs', `/home/wm/profile:rw,nosuid,size=768m,mode=0700,uid=${uid},gid=${gid}`,
    '--tmpfs', `/home/wm/downloads:rw,noexec,nosuid,size=64m,mode=0700,uid=${uid},gid=${gid}`,
    ...(spec.workdir ? ['--workdir', spec.workdir] : []),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', ...(spec.seccompProfile ? ['--security-opt', `seccomp=${spec.seccompProfile}`] : []),
    '--pids-limit', String(spec.pidsLimit ?? 512), '--memory', spec.memory ?? '2g', '--cpus', spec.cpus ?? '2', '--ipc', 'private',
    '--label', `${OWNER_LABELS.attempt}=${ctx.attempt_id}`, '--label', `${OWNER_LABELS.owner}=${owner}`, ...Object.entries(spec.labels ?? {}).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
    ...Object.entries({ HOME: '/home/wm', TMPDIR: '/home/wm/profile', EXECUTOR_MODE: 'container', ...env }).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    spec.image, ...spec.entry, '--backend', ctx.backend
  ];
  const problems = argvProblems(argv);
  if (problems.length) throw new Error(`refusing to start the executor container: ${problems.join('; ')}`);
  return argv;
}

/** Starts `docker <args>` (injectable for tests: a fake docker CLI). */
export type DockerSpawn = (args: string[]) => ChildProcess;
/** Runs a short docker command to completion; stderr says why it failed (review r8 §4.2: "No such container" is not "engine down"). */
export type DockerExec = (args: string[]) => Promise<{ code: number; stdout: string; stderr?: string; timedOut?: boolean }>;

export const realDockerSpawn: DockerSpawn = args => spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
export const realDockerExec: DockerExec = args => new Promise(resolve => execFile('docker', args, { windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) || 1 : 0, stdout: String(stdout), stderr: String(stderr), timedOut: Boolean((err as { killed?: boolean } | null)?.killed) })));

/** What `docker container inspect` says about a container: present (with its id and labels), gone, or not known. */
export type Inspected = { state: 'present'; id: string; attempt: string; owner: string } | { state: 'gone' } | { state: 'unknown'; why: string };
export function classifyInspect(r: Awaited<ReturnType<DockerExec>>): Inspected {
  if (r.timedOut) return { state: 'unknown', why: 'docker inspect timed out' };
  if (r.code === 0) {
    const [id, attempt, owner] = r.stdout.trim().split('|');
    return id ? { state: 'present', id, attempt: attempt ?? '', owner: owner ?? '' } : { state: 'unknown', why: 'docker inspect printed no id' };
  }
  // Only the engine's own answer proves absence; a daemon that is down, a permission error, a timeout prove nothing.
  if (/No such (container|object)/i.test(r.stderr ?? '')) return { state: 'gone' };
  return { state: 'unknown', why: `docker inspect exit ${r.code}: ${(r.stderr ?? '').trim().split('\n')[0]?.slice(0, 160) || 'no error text'}` };
}

const INSPECT_FORMAT = `{{.Id}}|{{index .Config.Labels "${OWNER_LABELS.attempt}"}}|{{index .Config.Labels "${OWNER_LABELS.owner}"}}`;

export class ContainerLauncher implements Launcher {
  readonly kind = 'container' as const;
  constructor(private readonly spec: ContainerSpec, private readonly docker: { spawn: DockerSpawn; exec: DockerExec } = { spawn: realDockerSpawn, exec: realDockerExec }) {}

  /** Every docker command names the fixed context (review r8 §4.2). */
  private cli(args: string[]): string[] { return ['--context', this.spec.context, ...args]; }

  async launch(ctx: { attempt_id: string; backend: Backend }): Promise<ExecutorHandle> {
    const owner = randomUUID(), argv = containerArgv(this.spec, ctx, owner), name = `wm-exec-${ctx.attempt_id}`;
    const child = this.docker.spawn(this.cli(argv));
    // Killing the attached client does not stop a container: the container itself is killed by name.
    const kill = () => { void this.docker.exec(this.cli(['container', 'kill', name])); treeKill(child); };
    return handleOf(child, async () => {
      // Review r8 §4.2: --rm removes the container when it exits. Removal is decided on the engine's answers only:
      // gone ("No such container"), or present with this attempt's and this launch's labels, removed by its id and
      // checked gone again. A container that is not ours is never touched; an answer that proves nothing is not clean.
      const evidence: Record<string, unknown> = { container: name, context: this.spec.context };
      const first = classifyInspect(await this.docker.exec(this.cli(['container', 'inspect', '--format', INSPECT_FORMAT, name])));
      evidence.inspect = first.state;
      if (first.state === 'gone') return { clean: true, reason: null, evidence };
      if (first.state === 'unknown') return { clean: false, reason: `container ${name}: removal not confirmed (${first.why})`, evidence };
      evidence.id = first.id;
      if (first.attempt !== ctx.attempt_id || first.owner !== owner) return { clean: false, reason: `a container named ${name} does not carry this attempt's labels; left in place`, evidence };
      const rm = await this.docker.exec(this.cli(['container', 'rm', '-f', first.id]));
      evidence.rm_exit = rm.code;
      const after = classifyInspect(await this.docker.exec(this.cli(['container', 'inspect', '--format', INSPECT_FORMAT, first.id])));
      evidence.after = after.state;
      if (after.state === 'gone') return { clean: true, reason: null, evidence };
      return { clean: false, reason: after.state === 'present' ? `container ${name} is still present after docker rm -f` : `container ${name}: removal not confirmed (${after.why})`, evidence };
    }, kill);
  }
}
