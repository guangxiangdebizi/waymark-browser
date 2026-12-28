import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EXPERIMENT_MARK, type Experiment } from '../../core/experiment.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { saveSettings } from '../../core/secrets/settingsSecrets.js';

const HERE = fileURLToPath(new URL('../../..', import.meta.url));
const FROM_SOURCE = import.meta.url.endsWith('.ts');
const START_MS = 60_000;

/** A Waymark of its own for one run, in a new data folder that is removed afterwards. */
export interface Instance {
  call(tool: string, args: Record<string, unknown>): Promise<any>;
  api(path: string, body?: unknown): Promise<any>;
  output(): string;
  /** Its folder goes when Windows lets it; see `removed`. */
  close(): Promise<void>;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const { port } = server.address() as { port: number };
  await new Promise(done => server.close(done));
  return port;
}

/** The Waymark and the browser it started. Elsewhere than on Windows the browser's own watcher ends it with its parent. */
async function endTree(child: ChildProcess): Promise<void> {
  if (process.platform === 'win32') await promisify(execFile)('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }).catch(() => child.kill());
  else child.kill('SIGKILL');
}

const left = new Set<string>();
/** Windows holds the files of a browser that was ended for seconds, at times for minutes. No run waits for that. */
function sweep(): void { for (const home of left) try { rmSync(home, { recursive: true, force: true }); left.delete(home); } catch { /* still held */ } }
/** Removes the folders of all closed runs and names those that Windows still holds after a minute. */
export async function removed(): Promise<string[]> {
  for (const until = Date.now() + 60_000; left.size && Date.now() < until; await new Promise(done => setTimeout(done, 500))) sweep();
  return [...left];
}

const merge = (a: Record<string, any>, b: Record<string, any>): Record<string, any> => Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map(key => [key, isGroup(a[key]) && isGroup(b[key]) ? merge(a[key], b[key]) : b[key] ?? a[key]]));
const isGroup = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** What can be set in the settings file goes there too, so that a config/local.json of this installation does not win. */
function writeHome(home: string, port: number, settings: Record<string, any>, run: Experiment, release?: string): string {
  const data = join(home, 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, EXPERIMENT_MARK), JSON.stringify({ made: new Date().toISOString() }));
  const config = merge({
    settingsFile: join(data, 'settings.json'), taskDirectory: join(data, 'tasks'), server: { host: '127.0.0.1', port }, audit: { directory: join(data, 'audit'), captureScreenshots: false },
    browser: { userDataDir: join(data, 'profile'), openHomeOnStartup: false, ambientMouse: { enabled: false }, pacing: { seed: String(run.seed ?? '') }, geo: 'host',
      // The range stands for the open web. As a page of this computer it would get direct input, and there would be nothing human to measure (#101).
      inputRules: [{ origin: '*', tier: 'standard_web' }] }, challenge: { ocrPrewarm: 'off' }, downloads: { directory: join(data, 'downloads') }
  }, settings);
  const { ambientMouse, engine, persona } = config.browser;
  const settingsFile = join(data, 'settings.json');
  saveSettings(secretsOf({ settingsFile }), settingsFile, {
    network: { checkEgress: false }, browser: { ambientMouse: { enabled: ambientMouse.enabled }, ...(engine ? { engine } : {}), ...(persona ? { persona } : {}) }, ...(config.capabilities ? { capabilities: config.capabilities } : {}), ...(config.netlog ? { netlog: config.netlog } : {}),
    profiles: { lab: { cookies: { anonymous: true }, ...(engine ? { engine } : {}), ...(persona ? { persona } : {}), geo: 'host',
      // A release from before #213 draws another card by itself and does not know the word.
      device: { seed: `experiment-${run.seed ?? 0}`, ...(run.factors['persona.webgl'] === 'on' && !release ? { gpu: 'random' } : {}) } } }
  });
  const file = join(home, 'config.json');
  writeFileSync(file, JSON.stringify(config));
  return file;
}

export async function startInstance(settings: Record<string, any>, run: Experiment, release?: string): Promise<Instance> {
  const home = mkdtempSync(join(tmpdir(), 'wm-exp-')), port = await freePort(), base = `http://127.0.0.1:${port}`;
  const config = writeHome(home, port, settings, run, release), root = release ?? HERE;
  const entry = release || !FROM_SOURCE ? [join(root, 'dist', 'index.js')] : ['--import', 'tsx', join(root, 'src', 'index.ts')];
  if (!existsSync(entry.at(-1)!)) throw new Error(`There is no built Waymark in ${root}.`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:WAYMARK|AGENT_BROWSER)_/.test(name)));
  const child: ChildProcess = spawn(process.execPath, entry, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...env, WAYMARK_CONFIG: config, WAYMARK_PORT: String(port), WAYMARK_KEY_BACKEND: 'file', WAYMARK_EXPERIMENT: JSON.stringify(run) } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => { output = (output + String(chunk)).slice(-8000); });
  const ended = new Promise<void>(done => child.once('exit', () => done())), client = new Client({ name: 'waymark-experiment', version: '1' });
  const api = async (path: string, body?: unknown) => (await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'X-Waymark-Local-Settings': '1' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json();
  const close = async () => {
    await client.close().catch(() => undefined);
    // Nothing in this folder is kept, so nothing has to be saved.
    if (child.exitCode === null && child.signalCode === null) { await endTree(child); await ended; }
    left.add(home);
    sweep();
  };
  try {
    for (const until = Date.now() + START_MS; ;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Waymark ended while starting: ${output.slice(-600)}`);
      if (await fetch(`${base}/health`).then(res => res.ok, () => false)) break;
      if (Date.now() > until) throw new Error(`Waymark did not start within ${START_MS / 1000} s: ${output.slice(-600)}`);
      await new Promise(done => setTimeout(done, 150));
    }
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?agent=experiment`)));
  } catch (error) { await close(); throw error; }
  return {
    api, close, output: () => output,
    call: async (tool, args) => {
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 90_000 }), text = (result.content as Array<{ text?: string }>)[0]?.text ?? '';
      const json = text.startsWith('[UNTRUSTED') ? text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')) : text;
      if (result.isError) throw new Error(`${tool}: ${text.slice(0, 500)}`);
      return JSON.parse(json);
    }
  };
}
