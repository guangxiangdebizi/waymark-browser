import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import electron from 'electron';

const directory = mkdtempSync(join(tmpdir(), 'waymark-electron-suite-'));
const probe = createServer();
await new Promise(done => probe.listen(0, '127.0.0.1', done));
const { port } = probe.address();
await new Promise(done => probe.close(done));
if (port === 9510) throw new Error('The test must not use the regular Waymark port');
const base = `http://127.0.0.1:${port}`;
const path = join(directory, 'config.json');
const settingsFile = join(directory, 'settings.json');
const test = process.argv[2] ?? 'tests/electron_mcp_e2e.ts';
// Left out, an agent's tabs open where a person without a setting gets them (#90): in an installed Chrome, with a mirror in the window. `electron`: in the window itself.
const engine = process.argv[3];
writeFileSync(settingsFile, JSON.stringify({ network: { checkEgress: test === 'tests/egress_electron_e2e.ts' } }));
const persona = test === 'tests/persona_electron_e2e.ts';
writeFileSync(path, JSON.stringify({
  settingsFile, server: { port }, audit: { directory: join(directory, 'audit') },
  browser: { userDataDir: join(directory, 'profile'), ...(engine ? { engine } : {}) }, challenge: { ocrPrewarm: 'off' },
  ...(test === 'tests/challenge_focus_e2e.ts' ? { profiles: { a: {}, b: {}, c: {} } } : {}),
  // Issue #15: a new profile (its Persona, geo pinned to JP so it differs from any host) and one that already browsed.
  ...(persona ? { profiles: { fresh: { geo: 'JP', engine: 'electron' }, legacy: { engine: 'electron' } } } : {}),
  ...(test === 'tests/egress_electron_e2e.ts' ? { proxy: { default: 'direct' } } : {})
}));
const env = { ...process.env, WAYMARK_CONFIG: path, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1', WAYMARK_URL: base };
delete env.ELECTRON_RUN_AS_NODE;
// The key for what this app seals lies in its own folder: the one of Windows or of a keyring is not there in every session (#143).
env.WAYMARK_KEY_BACKEND ??= 'file';
mkdirSync(join(directory, 'profile'), { recursive: true });
writeFileSync(join(directory, 'profile', 'DevToolsActivePort'), '65431\n/devtools/browser/stale-uuid\n');
if (persona) {
  const seeded = spawnSync(electron, [resolve('tests/fixtures/seed-electron-profile.cjs'), join(directory, 'profile', 'profiles', 'legacy')], { env, stdio: 'inherit', timeout: 60_000 });
  if (seeded.status !== 0) throw new Error('Seeding the legacy profile failed');
}
env.WAYMARK_TEST_PROFILE = join(directory, 'profile');
if (test === 'tests/task_memory_e2e.ts') Object.assign(env, { WAYMARK_MEMORY_BENCH: '1', WAYMARK_TEST_PROFILE: join(directory, 'profile') });
const child = spawn(electron, [...(env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean), resolve('dist/app/electron-main.js')], { env, stdio: 'inherit' });
const closed = new Promise(done => { child.once('error', done); child.once('exit', done); });
try {
  const deadline = Date.now() + 60_000;
  while (!await fetch(base + '/health').then(r => r.ok, () => false)) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error('Isolated Electron did not start');
    await sleep(250);
  }
  const runner = spawn(process.execPath, ['--import', 'tsx', test], { env, stdio: 'inherit' });
  process.exitCode = await new Promise(done => { runner.once('exit', code => done(code ?? 1)); runner.once('error', () => done(1)); });
} finally {
  if (child.exitCode === null && child.pid) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
  await closed;
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
