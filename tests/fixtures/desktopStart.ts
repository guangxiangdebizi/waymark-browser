import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { desktopEnv } from '../../src/app/desktopEnv.js';
import { sleep, until } from './electronApp.js';
import { removeDir } from './removeDir.js';

/** The build under test. WAYMARK_TEST_APP names another one. */
export const APP = resolve(process.env.WAYMARK_TEST_APP ?? '.');
export const root = mkdtempSync(join(tmpdir(), 'waymark-start-'));
const running = new Set<ChildProcess>();
/** After the last test: whatever still runs is ended. */
export async function endAll(): Promise<void> { for (const child of running) await gone(child, 0); removeDir(root); }

export async function gone(child: ChildProcess, ms = 20_000): Promise<number | null | 'still running'> {
  const end = Date.now() + ms;
  while (child.exitCode === null && child.signalCode === null && Date.now() < end) await sleep(50);
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await sleep(500); running.delete(child); return 'still running'; }
  running.delete(child);
  return child.exitCode;
}
export const freePort = () => new Promise<number>(done => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); }); });

let folders = 0;
export async function newData(port?: number) {
  const directory = join(root, `data-${++folders}`), config = join(directory, 'config.json');
  mkdirSync(directory);
  port ??= await freePort();
  writeFileSync(config, JSON.stringify({ settingsFile: join(directory, 'settings.json'), server: { port }, audit: { directory: join(directory, 'audit'), captureScreenshots: false },
    challenge: { ocrPrewarm: 'off' }, network: { checkEgress: false }, taskDirectory: join(directory, 'tasks'), browser: { engine: 'electron', userDataDir: join(directory, 'profile'), ambientMouse: { enabled: false } } }));
  return { directory, config, port };
}
export type Data = Awaited<ReturnType<typeof newData>>;

export interface Seen { box?: string; notice?: string; text?: string; window?: string; handle?: number; minimized?: boolean; bounds?: { x: number; y: number; width: number; height: number }; taskbar?: boolean; /** A question or a guide over the window. */ over?: 'seen' | 'gone' }
/** What a person at the screen sees of a start, and does to its window (desktopStart.cjs). */
export function watch(seen: string) {
  const entries = () => existsSync(seen) ? readFileSync(seen, 'utf8').split('\n').filter(line => line.endsWith('}')).map(line => JSON.parse(line) as Seen) : [];
  const windows = () => entries().flatMap(entry => entry.window ?? []);
  const last = () => entries().findLast(({ window }) => window === 'seen' || window === 'gone');
  /** Whether anything lies over the window now. */
  const over = () => entries().findLast(entry => entry.over)?.over === 'seen';
  return { seen, entries, windows, last, over, /** Whether the window is there for a person now. */ sees: () => last()?.window === 'seen', box: () => entries().find(entry => entry.box),
    person: (act: 'minimize' | 'maximize' | 'close') => writeFileSync(`${seen}.${act}`, ''), move: (to: object) => writeFileSync(`${seen}.move`, JSON.stringify(to)) };
}
export const PRELOAD = resolve('tests/fixtures/desktopStart.cjs');
/** The command of a start, also for a launch.cmd. */
export const command = (app = APP) => [electronPath as unknown as string, ...(process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean), '-r', PRELOAD, join(app, 'dist', 'app', 'electron-main.js')];

/** attended: started like an icon does, so nobody reads the output and a box is the only way to say something. */
export function start(data: Data, { attended = true, app = APP, env = {} }: { attended?: boolean; app?: string; env?: Record<string, string> } = {}) {
  const seen = join(data.directory, `seen-${++folders}.jsonl`), [electron, ...args] = command(app);
  const child = spawn(electron, args, { cwd: app, env: { ...desktopEnv(), WAYMARK_CONFIG: data.config, WAYMARK_INPROCESS: '1', TEST_SEEN: seen, ...env }, stdio: attended ? 'ignore' : ['ignore', 'pipe', 'pipe'] });
  running.add(child);
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { log += chunk; });
  return { child, log: () => log, ...watch(seen) };
}
export const answers = (data: Data) => fetch(`http://127.0.0.1:${data.port}/readyz`).then(r => r.ok, () => false);
export const ready = async (data: Data, child: ChildProcess) => await until('Waymark to be ready', async () => {
  if (child.exitCode !== null) throw new Error(`it ended with code ${child.exitCode}`);
  return await answers(data);
}, 60_000);
/** As `waymark stop` asks, or with `returns` an upgrade. */
export const askToClose = async (data: Data, returns = false) => (await fetch(`http://127.0.0.1:${data.port}/api/restart/quit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-waymark-local-settings': '1' }, body: JSON.stringify({ force: true, ...(returns ? { returns } : {}) }) })).status;
export const close = async (data: Data, child: ChildProcess) => {
  assert.equal(await askToClose(data), 200);
  assert.equal(await gone(child), 0, 'a Waymark that is asked to close ends with 0');
};
