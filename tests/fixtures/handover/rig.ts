import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { processRuns } from '../../../src/browser/engine/handover/processMark.js';
import { findChromiumFamilyExecutable } from '../../../src/browser/engine/stealthChromium.js';
import { removeDir } from '../removeDir.js';
import type { BrowserRecord } from '../../../src/core/state/handoverRecord.js';

/** Waymark processes in server mode that follow one another on one data folder, for the handover tests (#142). */
export const chromium = (() => { try { return findChromiumFamilyExecutable('chromium', 'auto'); } catch { return undefined; } })();
export const noChromium = chromium ? false : 'No Chromium on this host';
/** Several browsers at once leave a Windows laptop, or a server with a few cores, no time to be on time. */
export const slow = process.platform === 'win32' || availableParallelism() < 8;
const repo = fileURLToPath(new URL('../../../', import.meta.url));

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** To list the processes stops everything here for seconds on Windows, and tests beside this one do it too: the last look comes after the time is up. */
export async function until(what: string, done: () => unknown, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const late = Date.now() >= end;
    if (await done()) return;
    if (late) throw new Error(`Not within ${ms} ms: ${what}`);
  }
}
/** Every process as "<pid> <command line>". */
function processes(): string[] {
  const [tool, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.CommandLine }"]] as const
    : ['ps', ['-eo', 'pid=,args=']] as const;
  return execFileSync(tool, args, { encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true }).split('\n');
}
const running = (matches: (line: string) => boolean): number[] => processes().filter(matches).map(line => Number.parseInt(line, 10)).filter(processRuns);
/** Browser processes that use a folder below `root`, without the ones they start themselves. */
export const browsersOf = (root: string): number[] => running(line => line.includes(`--user-data-dir=${root}`) && !line.includes('--type='));
/** The processes that keep those browsers open between two Waymarks. */
export const keepersOf = (root: string): number[] => running(line => line.includes('keeperEntry') && line.includes(root));

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

export async function site(t: TestContext, body: (path: string) => string): Promise<{ url: string; hits: string[] }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => { hits.push(req.url!); res.setHeader('content-type', 'text/html'); res.end(body(req.url!)); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, hits };
}

export interface Running { proc: ChildProcess; output: () => string; exited: Promise<void> }

export class Instance {
  readonly root = mkdtempSync(join(tmpdir(), 'wm-handover-'));
  readonly profile = join(this.root, 'data/profile');
  running?: Running;
  private session?: string;
  private id = 0;
  constructor(readonly port: number, private readonly settings: Record<string, any>) {}

  static async create<T extends Instance = Instance>(this: new (port: number, settings: Record<string, any>) => T, t: TestContext, settings: Record<string, any> = {}): Promise<T> {
    const instance = new this(await freePort(), settings);
    t.after(async () => {
      instance.running?.proc.kill('SIGKILL');
      await until('every browser of the test is gone', () => !browsersOf(instance.root).length).catch(() => { for (const pid of browsersOf(instance.root)) process.kill(pid, 'SIGKILL'); });
      removeDir(instance.root);
    });
    return instance;
  }

  configure(change: Record<string, any> = {}): void {
    const { browser, ...rest } = this.settings;
    writeFileSync(join(this.root, 'config.json'), JSON.stringify({
      server: { host: '127.0.0.1', port: this.port }, settingsFile: join(this.root, 'data/settings.json'), taskDirectory: join(this.root, 'data/tasks'),
      audit: { directory: join(this.root, 'data/audit') }, network: { checkEgress: false }, ...rest,
      browser: { userDataDir: this.profile, headless: true, openHomeOnStartup: false, restoreWorkspace: true, executablePath: chromium, persona: 'off', ...browser, ...change }
    }));
  }

  /** What a start runs. */
  protected launch(): ChildProcess {
    return spawn(process.execPath, ['--import', 'tsx', join(repo, 'src/index.ts')], { cwd: repo, env: { ...process.env, WAYMARK_CONFIG: join(this.root, 'config.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  async start(change?: Record<string, any>): Promise<Running> {
    this.configure(change);
    const proc = this.launch();
    let text = '';
    for (const stream of [proc.stdout!, proc.stderr!]) stream.on('data', chunk => { text += chunk; });
    this.running = { proc, output: () => text, exited: new Promise(resolve => proc.once('exit', () => resolve())) };
    await until('Waymark is ready', async () => {
      if (proc.exitCode !== null) throw new Error(`Waymark ended: ${text}`);
      return await fetch(`http://127.0.0.1:${this.port}/readyz`).then(res => res.ok, () => false);
    }, 40_000).catch(error => { throw new Error(`${error.message}\n${text}`); });
    return this.running;
  }

  async api(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, { method, headers: { 'X-Waymark-Local-Settings': '1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return res.json();
  }

  async rpc(method: string, params: unknown, notify = false): Promise<any> {
    const res = await fetch(`http://127.0.0.1:${this.port}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.session ? { 'mcp-session-id': this.session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(notify ? {} : { id: ++this.id }) })
    });
    this.session ??= res.headers.get('mcp-session-id') ?? undefined;
    const text = await res.text();
    return text ? JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) : undefined;
  }
  async connect(): Promise<void> {
    this.session = undefined;
    await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } });
    await this.rpc('notifications/initialized', {}, true);
  }
  /** The text of a tool's answer; page content comes without its wrapper. */
  async call(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const answer = await this.rpc('tools/call', { name, arguments: args });
    if (!answer?.result) throw new Error(JSON.stringify(answer));
    return answer.result.content.map((item: { text?: string }) => item.text ?? '').join('\n');
  }
  async json(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const text = await this.call(name, args), start = text.indexOf('\n{') < 0 ? text.indexOf('{') : text.indexOf('\n{') + 1;
    return JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
  }
  evaluate = async (expression: string, args: Record<string, unknown> = {}): Promise<any> => {
    const answer = await this.json('evaluate', { expression, ...args });
    if (!('result' in answer)) throw new Error(`evaluate: ${JSON.stringify(answer)}`);
    return answer.result;
  };

  /** Asks the running Waymark to leave its browsers open, and waits until it is gone. */
  async leave(options: Record<string, unknown> = {}): Promise<any> {
    const answer = await this.api('POST', '/api/restart/quit', { handover: true, seconds: 60, ...options });
    if (answer.ok) await this.running!.exited;
    return answer;
  }
  async stop(): Promise<void> { this.running!.proc.kill('SIGTERM'); await this.running!.exited; }

  recordFile(folder = this.profile): string { return join(folder, 'waymark-browser-handover.json'); }
  record(folder?: string): BrowserRecord { return JSON.parse(readFileSync(this.recordFile(folder), 'utf8')); }
  hasRecord(folder?: string): boolean { return existsSync(this.recordFile(folder)); }
  events(action: string): Array<Record<string, any>> {
    return readFileSync(join(this.root, 'data/audit/events.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.action === action);
  }
}

/** Runs one side of a handover (side.ts) until it ends or kills itself, and returns what it said. */
export async function side(role: 'leave' | 'take', root: string, persona: string, step: string, ...more: string[]): Promise<{ lines: string[]; proc: ChildProcess; ended: Promise<void> }> {
  const proc = spawn(process.execPath, ['--import', 'tsx', join(repo, 'tests/fixtures/handover/side.ts'), role, root, persona, step, ...more], { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] });
  const lines: string[] = [];
  const ended = new Promise<void>(resolve => proc.once('exit', () => resolve()));
  createInterface({ input: proc.stdout! }).on('line', line => lines.push(line));
  if (step === 'stays') await until('the browser is left', () => lines.includes('left'), 40_000);
  else await ended;
  await sleep(20);
  return { lines, proc, ended };
}
