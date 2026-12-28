import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { argvProblems, EXECUTOR_ENTRY, PROBE_ENTRY, TSX_IMPORT } from '../isolation/launch.js';

/**
 * A fake docker CLI for tests/ablation_isolation*.test.ts and tests/ablation_r8_isolation.test.ts (not a test file). It
 * records every argv to FAKE_DOCKER_LOG and:
 * - "--context <name>" in front is required (review r8 §4.2: a fixed context) and stripped; without it: exit 125;
 * - run: refuses (exit 125) an argv the launcher's own checker refuses; otherwise plays the container by starting the
 *   real executor or probe entry (the image's <code root>/benchmarks/ablation/isolation/<entry>.ts mapped to this
 *   repository) with only the -e variables (plus what a Windows Node process needs to start), stdio piped through, so
 *   the frame protocol and the probe's output run end to end. It does not isolate anything: a probe it runs reaches the
 *   host, which the acceptance script must report as FAIL;
 * - container inspect: FAKE_DOCKER_INSPECT decides — "gone" (default: exit 1, "No such container"), "stuck" (the
 *   container is listed with the labels of its run, also after rm), "down" (exit 1, the engine cannot be reached),
 *   "foreign" (listed, with another attempt's labels);
 * - container rm, container kill: exit 0.
 */

const raw = process.argv.slice(2);
if (process.env.FAKE_DOCKER_LOG) appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(raw) + '\n');
if (raw[0] !== '--context' || !raw[1]) { process.stderr.write('fake docker: no --context given\n'); process.exit(125); }
const argv = raw.slice(2);

/** The labels of the run that started the container of this name (from the log). */
function labelsOf(name: string): Record<string, string> {
  const log = process.env.FAKE_DOCKER_LOG;
  if (!log || !existsSync(log)) return {};
  for (const line of readFileSync(log, 'utf8').trim().split('\n').reverse()) {
    const a = (JSON.parse(line) as string[]).slice(2);
    if (a[0] !== 'run' || a[a.indexOf('--name') + 1] !== name) continue;
    return Object.fromEntries(a.flatMap((x, i) => (a[i - 1] === '--label' ? [x.split('=') as [string, string]] : [])));
  }
  return {};
}

if (argv[0] === 'run') {
  const problems = argvProblems(argv);
  if (problems.length) { process.stderr.write(`fake docker: refused: ${problems.join('; ')}\n`); process.exit(125); }
  const image = argv.findIndex(a => /@sha256:[0-9a-f]{64}$/.test(a));
  const entry = argv.slice(image + 1), file = entry.findIndex(a => /isolation\/(executor|probe)\.ts$/.test(a));
  if (file < 0) { process.stderr.write('fake docker: unknown entry\n'); process.exit(127); }
  const local = entry[file].endsWith('probe.ts') ? PROBE_ENTRY : EXECUTOR_ENTRY;
  const env: NodeJS.ProcessEnv = {};
  for (const [i, a] of argv.entries()) if (argv[i - 1] === '-e') { const [k, ...v] = a.split('='); env[k] = v.join('='); }
  for (const k of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'windir', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'ProgramFiles', 'ProgramFiles(x86)', 'USERPROFILE']) if (process.env[k]) env[k] = process.env[k];
  const cwd = mkdtempSync(`${tmpdir()}/fake-container-`);
  env.TEMP = cwd; env.TMP = cwd; env.TMPDIR = cwd;
  const child = spawn(process.execPath, ['--import', TSX_IMPORT, local, ...entry.slice(file + 1)], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.once('exit', code => { process.exitCode = code ?? 1; process.stdin.destroy(); });
} else if (argv[0] === 'container' && argv[1] === 'inspect') {
  const target = argv.at(-1)!, mode = process.env.FAKE_DOCKER_INSPECT ?? (process.env.FAKE_DOCKER_STUCK === '1' ? 'stuck' : 'gone');
  // By name: the labels of the run that made it; by id (after rm): the id is still listed, labels as such do not matter.
  const labels = target.startsWith('wm-exec-') ? labelsOf(target) : {};
  if (mode === 'down') { process.stderr.write('error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/containers/x/json": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.\n'); process.exitCode = 1; }
  else if (mode === 'stuck') { process.stdout.write(`0123456789ab|${labels['wm.attempt'] ?? ''}|${labels['wm.owner'] ?? ''}\n`); process.exitCode = 0; }
  else if (mode === 'foreign') { process.stdout.write('ba9876543210|another-attempt|another-owner\n'); process.exitCode = 0; }
  else { process.stderr.write(`Error response from daemon: No such container: ${target}\n`); process.exitCode = 1; }
} else process.exitCode = 0;
