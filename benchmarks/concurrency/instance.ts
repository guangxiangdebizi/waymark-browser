import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Cell } from './plan.js';

/** A connection to the main process's inspector, or to a page of the window. */
export interface DevTools { send(method: string, params?: object): Promise<any>; eval<T = any>(expression: string, extra?: object): Promise<T>; close(): void }
export async function devtools(url: string): Promise<DevTools> {
  const socket = new WebSocket(url), waiting = new Map<number, (message: any) => void>();
  await new Promise<void>((done, fail) => { socket.onopen = () => done(); socket.onerror = () => fail(new Error(`no DevTools at ${url}`)); });
  let next = 0;
  socket.onmessage = event => { const message = JSON.parse(String(event.data)); waiting.get(message.id)?.(message); waiting.delete(message.id); };
  // Whoever still waits when the other side goes away gets an answer.
  socket.onclose = () => { for (const answer of waiting.values()) answer({ error: { message: 'DevTools connection closed' } }); waiting.clear(); };
  const send: DevTools['send'] = async (method, params) => {
    const id = ++next, answer = new Promise<any>(done => waiting.set(id, done));
    socket.send(JSON.stringify({ id, method, params }));
    const { result, error } = await answer;
    if (error) throw new Error(error.message);
    return result;
  };
  return {
    send, close: () => socket.close(),
    eval: async (expression, extra = {}) => {
      const { result, exceptionDetails: failure } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...extra });
      if (failure) throw new Error(failure.exception?.description ?? failure.text);
      return result.value;
    }
  };
}

export const freePort = async (): Promise<number> => { const s = createServer(); await new Promise<void>(done => s.listen(0, '127.0.0.1', done)); const { port } = s.address() as AddressInfo; await new Promise(done => s.close(done)); return port; };
export async function until<T>(check: () => T | Promise<T>, label: string, ms = 90_000): Promise<NonNullable<T>> {
  for (const deadline = Date.now() + ms; ; await sleep(100)) {
    const value = await Promise.resolve().then(check).catch(() => undefined);
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
  }
}

/** Ends the browsers whose command line names this profile folder, and no others. */
function killing(userData: string): [file: string, args: string[], options: { stdio: 'ignore'; windowsHide: true; env: NodeJS.ProcessEnv; timeout: number }] {
  const options = { stdio: 'ignore' as const, windowsHide: true as const, env: { ...process.env, WM_BENCH_PROFILE: userData }, timeout: 60_000 };
  if (process.platform !== 'win32') return ['pkill', ['-9', '-f', '--', userData.replace(/[^\w/-]/g, '.')], options];
  const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:WM_BENCH_PROFILE) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  return ['powershell.exe', ['-NoProfile', '-Command', script], options];
}
/** Without holding up whatever this process measures meanwhile. */
export const killBrowsers = (userData: string): Promise<void> => new Promise(done => { const child = spawn(...killing(userData)); child.once('exit', () => done()); child.once('error', () => done()); });

export interface InstanceOptions { app: string; engine: Cell['engine']; dir: string; headless: boolean; port?: number; userSettings?: Record<string, unknown> }
/** One Waymark on folders of its own, as its own process, seen from outside: unmodified, through its inspector and its HTTP address. */
export class Instance {
  child!: ChildProcess;
  main!: DevTools;
  exit?: { code: number | null; signal: string | null; at: string };
  private constructor(readonly opts: InstanceOptions, readonly port: number, readonly inspectPort: number) {}
  get base(): string { return `http://127.0.0.1:${this.port}`; }
  get userData(): string { return join(this.opts.dir, 'profile'); }
  get auditDir(): string { return join(this.opts.dir, 'audit'); }

  static async start(opts: InstanceOptions): Promise<Instance> {
    const instance = new Instance(opts, opts.port ?? await freePort(), await freePort());
    await instance.launch();
    return instance;
  }

  private async launch(): Promise<void> {
    const { app, dir, engine, headless } = this.opts, desktop = engine !== 'server', entry = join(app, desktop ? 'dist/app/electron-main.js' : 'dist/index.js');
    if (!existsSync(entry)) throw new Error(`${entry} is missing; run npm run build first`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      settingsFile: join(dir, 'settings.json'), taskDirectory: join(dir, 'tasks'), server: { host: '127.0.0.1', port: this.port }, audit: { directory: this.auditDir, captureScreenshots: true },
      browser: { userDataDir: this.userData, headless: desktop ? false : headless, openHomeOnStartup: desktop, ...(desktop ? { engine } : {}) }, challenge: { ocrPrewarm: 'off' }
    }));
    const env: NodeJS.ProcessEnv = { ...process.env, WAYMARK_CONFIG: join(dir, 'config.json'), WAYMARK_PORT: String(this.port), ...(desktop ? { WAYMARK_INPROCESS: '1' } : {}) };
    delete env.ELECTRON_RUN_AS_NODE;
    const file = desktop ? createRequire(join(app, 'package.json'))('electron') as string : process.execPath, log = openSync(join(dir, 'app.log'), 'a');
    this.exit = undefined;
    this.child = spawn(file, [`--inspect=127.0.0.1:${this.inspectPort}`, ...(desktop ? (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean) : []), entry], { cwd: app, env, stdio: ['ignore', log, log], windowsHide: !desktop });
    this.child.once('exit', (code, signal) => { this.exit = { code, signal, at: new Date().toISOString() }; });
    await until(() => { if (this.exit) throw Object.assign(new Error('gone'), { gone: true }); return fetch(`${this.base}/health`).then(reply => reply.ok); }, `Waymark to start (${join(dir, 'app.log')})`, 240_000);
    const [{ webSocketDebuggerUrl }] = await until(() => fetch(`http://127.0.0.1:${this.inspectPort}/json/list`).then(reply => reply.json() as Promise<any[]>), 'the inspector');
    this.main = await devtools(webSocketDebuggerUrl);
  }

  inMain<T = any>(expression: string): Promise<T> { return this.main.eval<T>(expression, { includeCommandLineAPI: true }); }
  /** The port of the DevTools of the browser, where it wrote one down. */
  devtoolsPort(): string | undefined { const file = join(this.userData, 'DevToolsActivePort'); return existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/)[0] : undefined; }
  health(): Promise<any> { return fetch(`${this.base}/api/health`).then(reply => reply.json()); }

  /** Ends it with everything it started. A browser is no child of its own once its launcher has gone: it is known by the folder it uses. */
  stop(): void {
    this.main?.close();
    const running = !this.exit && this.child.pid !== undefined;
    if (process.platform === 'win32') {
      if (running) spawnSync('taskkill.exe', ['/PID', String(this.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else if (running) this.child.kill('SIGKILL');
    spawnSync(...killing(this.userData));
  }
  async restart(): Promise<void> { this.stop(); await until(() => this.exit, 'the old process to end', 20_000); await sleep(1500); await this.launch(); }
}
