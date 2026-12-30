import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';
import { INSTANCE_ENTRY } from './state/registry.js';

/**
 * The Waymark instances of this computer (#242). They are found where the command line finds them
 * (cli/src/waymark_browser/service.py): a folder per port, and the one `waymark start` runs. An instance that was given a
 * name is known by it, too. Of another instance only its state, its release and two numbers are read, over the same
 * loopback port its own console uses and without any token: what it does not tell everybody, it does not tell here.
 */
export interface InstanceCounts { waiting: number; running: number }
export interface InstanceRow extends Partial<InstanceCounts> {
  port: number;
  name?: string;
  self?: true;
  /** `locked`: it runs and wants a token for more. `silent`: something holds the port and does not answer in time. `updating`: an updater has it closed. */
  state: 'running' | 'starting' | 'locked' | 'silent' | 'stopped' | 'updating';
  version?: string;
}

/** A console asks every few seconds, and a computer that is short of time must not make every list wait for long. */
const ANSWER_MS = 1500;
const MOST_BYTES = 64 * 1024;
export const NAME_LENGTH = 40;
const NAMES_FILE = 'instance-names.json';

export const waymarkHome = (env: NodeJS.ProcessEnv = process.env): string => env.WAYMARK_HOME || join(homedir(), '.waymark');
const isPort = (port: number) => Number.isInteger(port) && port > 0 && port < 65536;
function json(file: string): any { try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return undefined; } }

export function instanceNames(home = waymarkHome()): Record<number, string> {
  const names = json(join(home, NAMES_FILE));
  return Object.fromEntries(Object.entries(names && typeof names === 'object' ? names as object : {}).flatMap(([port, name]) => isPort(Number(port)) && typeof name === 'string' && name.trim() ? [[Number(port), name.trim().slice(0, NAME_LENGTH)]] : []));
}

/** An empty name takes it away. */
export function nameInstance(port: number, name: string, home = waymarkHome()): Record<number, string> {
  const { [port]: _, ...names } = instanceNames(home), given = name.replace(/\s+/g, ' ').trim().slice(0, NAME_LENGTH);
  if (given) names[port] = given;
  mkdirSync(home, { recursive: true });
  atomicWriteFileSync(join(home, NAMES_FILE), `${JSON.stringify(names, null, 2)}\n`);
  return names;
}

/** Those that are there whether they run or not: each has its folder, or a name that somebody gave it. */
export function installedPorts(home = waymarkHome()): Set<number> {
  const folder = join(home, INSTANCE_ENTRY.directory), ports = new Set(Object.keys(instanceNames(home)).map(Number));
  const markers = [INSTANCE_ENTRY.settings, INSTANCE_ENTRY.windows, INSTANCE_ENTRY.posix];
  try { for (const name of readdirSync(folder)) if (/^\d+$/.test(name) && markers.some(file => existsSync(join(folder, name, file)))) ports.add(Number(name)); } catch { /* none was ever installed that way */ }
  return ports;
}

export function instancePorts(home = waymarkHome()): number[] {
  const ports = installedPorts(home);
  // This record outlives its Waymark when that was not ended by `waymark stop`. It says who belongs here, not who runs.
  try { ports.add(Number(new URL(json(join(home, 'app.json')).url).port)); } catch { /* `waymark start` runs none */ }
  return [...ports].filter(isPort).sort((a, b) => a - b);
}

type Answer = { status: number; body?: any } | 'stopped' | 'silent';
/** One question to a port of this computer: no proxy, no redirect, no token, and not more than a small answer. */
function ask(port: number, path: string, sent?: object): Promise<Answer> {
  const body = sent && JSON.stringify(sent), headers = { accept: 'application/json', ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-waymark-local-settings': '1' } : {}) };
  return new Promise(resolve => {
    const call = request({ host: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', agent: false, headers, timeout: ANSWER_MS }, answer => {
      let text = '';
      answer.setEncoding('utf8').on('data', part => { text += part; if (text.length > MOST_BYTES) call.destroy(); }).on('end', () => {
        try { resolve({ status: answer.statusCode ?? 0, body: JSON.parse(text) }); } catch { resolve({ status: answer.statusCode ?? 0 }); }
      }).on('error', () => resolve('silent'));
    });
    const late = setTimeout(() => call.destroy(), ANSWER_MS);
    call.on('close', () => { clearTimeout(late); resolve('silent'); });
    call.on('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED' ? 'stopped' : 'silent'));
    call.end(body);
  });
}

/** Tells another Waymark of this computer something about the window they share (app/sharedWindow.ts). Undefined: it is not there, or a release that knows nothing of it. */
export async function tellInstance(port: number, path: '/api/window/yield' | '/api/window/show', body: object): Promise<Record<string, unknown> | undefined> {
  const answer = await ask(port, path, body);
  return typeof answer === 'object' && answer.status === 200 && answer.body && typeof answer.body === 'object' ? answer.body as Record<string, unknown> : undefined;
}

const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

/** Takes over what is named here and nothing else, whatever the other one sends. */
export async function lookAt(port: number): Promise<Omit<InstanceRow, 'port' | 'name'>> {
  const health = await ask(port, '/health');
  if (typeof health === 'string') return { state: health };
  // Another program has the port now.
  if (!health.body || typeof health.body.ok !== 'boolean' || typeof health.body.access !== 'string') return { state: 'stopped' };
  const version = /^[\w.+-]{1,40}$/.exec(String(health.body.version ?? ''))?.[0], about = version ? { version } : {};
  if (!health.body.ok) return { state: 'starting', ...about };
  const counts = await ask(port, '/api/instances/counts');
  if (typeof counts === 'string') return { state: counts, ...about };
  if (counts.status === 401 || counts.status === 403) return { state: 'locked', ...about };
  // A release that does not count yet still says that it runs.
  return { state: 'running', ...about, ...(counts.status === 200 && counts.body ? { waiting: number(counts.body.waiting), running: number(counts.body.running) } : {}) };
}

/** Whether an updater has the instance of this folder closed and starts it again itself: `switching` in cli/src/waymark_browser/instance_files.py. Nobody can read the byte that it holds. */
function isSwitched(folder: string): boolean {
  let file: number | undefined;
  try {
    file = openSync(join(folder, INSTANCE_ENTRY.switching), 'r');
    readSync(file, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'EBUSY'; } finally { if (file !== undefined) closeSync(file); }
}

/** The same with what the folder of an installed one tells about it while nobody answers at its port. */
export async function stateOf(port: number, home = waymarkHome()): ReturnType<typeof lookAt> {
  const found = await lookAt(port);
  return found.state === 'stopped' && isSwitched(join(home, INSTANCE_ENTRY.directory, String(port))) ? { state: 'updating' } : found;
}

/** `console`: it runs and has no window to show, as a server and a release from before this. `missing`: nothing here can start it. */
export type Opened = 'shown' | 'starting' | 'updating' | 'console' | 'silent' | 'missing';

/** What was set for this process is not for another one. */
const FOREIGN = /^(?:WAYMARK_(?!HOME$)|ELECTRON_|NODE_OPTIONS$|PYTHONPATH$)/i;
export const environmentForOthers = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([name]) => !FOREIGN.test(name)));
function startThere(folder: string): void {
  // Named from its own folder: cmd takes a path with & or a bracket apart, and may have been told not to look here by itself.
  // Not `detached`, which leaves cmd without a console: the script then cannot switch to UTF-8 and does not find a folder
  // such as C:\Users\Jörg. What the script starts outlives this process all the same.
  spawn('cmd.exe', ['/d', '/c', '.\\launch.cmd'], { cwd: folder, env: { ...environmentForOthers(), WAYMARK_START_WINDOW: 'front' }, windowsHide: true, stdio: 'ignore' }).on('error', () => undefined).unref();
}

/** The window of this computer is to show the Waymark at `port` (#338). One that does not run is started, and then shows itself. */
export async function openInstance(port: number, section?: string, home = waymarkHome(), start = startThere): Promise<Opened> {
  const { state } = await stateOf(port, home);
  if (state === 'stopped') {
    const folder = join(home, INSTANCE_ENTRY.directory, String(port));
    if (process.platform !== 'win32' || !existsSync(join(folder, 'launch.cmd'))) return 'missing';
    start(folder);
    return 'starting';
  }
  if (state === 'silent' || state === 'starting' || state === 'updating') return state;
  const answer = await tellInstance(port, '/api/window/show', section === undefined ? {} : { section });
  return answer?.window === true ? 'shown' : 'console';
}
