import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { argument, madeWith, manifestOf, REPO } from '../shared/manifest.js';
import { Instance, killBrowsers } from './instance.js';
import type { Cell } from './plan.js';
import { processTree } from './processes.js';
import { setSuspended } from './suspend.js';

/**
 * Agents save numbered records on a local site while something breaks. The site's own list says which records arrived,
 * and how often. An agent does what a careful one does after an error: it opens the record again and looks whether it
 * is saved before it repeats anything.
 */
export const FAULTS = {
  'browser lost': 'The browser process ends, as in the most common failure of real use, a lost browser connection.',
  'service down': 'Waymark ends and is started again on the same folders after the pause; its clients connect anew.',
  'network gone': 'The site takes no connections for the pause and drops those it had. The network adapter is not touched.',
  'sleep and wake': 'Waymark and its browser are stopped where they are for the pause while the clock runs on. The computer itself does not sleep.'
} as const;
export type Fault = keyof typeof FAULTS;

export class RecordSite {
  readonly saved = new Map<string, number>();
  private server!: Server;
  port = 0;
  async open(): Promise<void> {
    this.server = createServer((req, res) => {
      const id = new URL(req.url!, 'http://x').pathname.slice(1);
      if (req.method === 'POST') { this.saved.set(id, (this.saved.get(id) ?? 0) + 1); res.writeHead(303, { location: `/${id}` }); res.end(); req.resume(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(this.saved.has(id) ? `<!doctype html><title>${id}</title><h1>Record ${id} is saved</h1>` : `<!doctype html><title>${id}</title><h1>New record ${id}</h1><form method="post"><label>Remark <input name="remark"></label> <button>Save record</button></form>`);
    });
    await new Promise<void>((done, fail) => { this.server.once('error', fail); this.server.listen(this.port, '127.0.0.1', done); });
    this.port = (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> { this.server.closeAllConnections(); await new Promise(done => this.server.close(done)); }
}

/** `from`: when the try that succeeded began. */
export interface Done { id: string; from: number; at: number }
/** What the site has against what the agents believe. `lost`: believed saved and not there. `duplicated`: there more than once. */
export function compare(believed: readonly string[], saved: ReadonlyMap<string, number>): { believed: number; saved: number; lost: string[]; duplicated: string[]; unnoticed: string[] } {
  const known = new Set(believed);
  return { believed: known.size, saved: saved.size, lost: [...known].filter(id => !saved.has(id)), duplicated: [...saved].filter(([, times]) => times > 1).map(([id]) => id), unnoticed: [...saved.keys()].filter(id => !known.has(id)) };
}

class RecordAgent {
  readonly done: Done[] = [];
  readonly errors: Record<string, number> = {};
  private client?: Client;
  private page?: number;
  constructor(private readonly index: number, private readonly base: () => string, private readonly site: RecordSite) {}

  private async call(name: string, args: Record<string, unknown>): Promise<any> {
    if (!this.client) { const client = new Client({ name: 'fault-agent', version: '1.0' }); await client.connect(new StreamableHTTPClientTransport(new URL(`${this.base()}/mcp?pace=fast`))); this.client = client; }
    const answer = await this.client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }).catch(error => { this.drop(); throw error; });
    const text = (answer.content as Array<{ text: string }>)[0].text, end = text.lastIndexOf('\n[END_UNTRUSTED'), body = JSON.parse(end < 0 ? text : text.slice(text.indexOf('\n') + 1, end));
    if (answer.isError) throw Object.assign(new Error(body.error), { code: body.code });
    return body;
  }
  private drop(): void { void this.client?.close().catch(() => undefined); this.client = undefined; }

  async run(running: () => boolean): Promise<void> {
    for (let n = 0; running(); n++) {
      const id = `a${this.index}-${n}`;
      while (running()) {
        const from = performance.now();
        try { if (await this.save(id)) { this.done.push({ id, from, at: performance.now() }); break; } }
        catch (error: any) {
          const key = error?.code ?? String(error?.message ?? error).slice(0, 50);
          this.errors[key] = (this.errors[key] ?? 0) + 1;
          if (['PAGE_CLOSED', 'PAGE_UNKNOWN', 'PAGE_REQUIRED'].includes(error?.code) || /page|tab/i.test(String(error?.message)) && /unknown|closed|no longer/i.test(String(error?.message))) this.page = undefined;
          await sleep(500);
        }
      }
    }
    this.drop();
  }
  /** True when the page says that the record is saved. */
  private async save(id: string): Promise<boolean> {
    if (this.page === undefined) this.page = (await this.call('tabs', { action: 'new' })).id;
    const page = this.page, seen = await this.call('navigate', { page, url: `http://127.0.0.1:${this.site.port}/${id}` });
    if (seen.title !== id) return false;
    if (/is saved/.test((await this.call('read', { page })).text)) return true;
    await this.call('act', { page, kind: 'fill', find: { role: 'textbox', name: 'Remark' }, value: `by ${id}` });
    const pressed = await this.call('act', { page, kind: 'click', find: { role: 'button', name: 'Save record' }, expect: { text: 'is saved' } });
    return pressed.expect?.passed === true;
  }
}

export interface FaultResult { fault: Fault; engine: string; agents: number; ok: boolean; pauseSeconds: number; error?: string; before: number; /** From the end of the fault until an agent had saved a record by a try that began after it, in ms; undefined: not within the limit. */ recoveryMs?: { first?: number; last?: number; recovered: number }; records?: ReturnType<typeof compare>; errors?: Record<string, number> }

async function inject(fault: Fault, instance: Instance, site: RecordSite, pauseMs: number): Promise<void> {
  if (fault === 'browser lost') { await killBrowsers(instance.userData); return; }
  if (fault === 'network gone') { await site.close(); await sleep(pauseMs); await site.open(); return; }
  if (fault === 'service down') { instance.stop(); await sleep(pauseMs); await instance.restart(); return; }
  const used = await processTree(instance.child.pid!);
  if (!used) throw new Error('processes cannot be listed on this system');
  setSuspended(used.pids, true);
  try { await sleep(pauseMs); } finally { setSuspended(used.pids, false); }
}

const LIMIT_MS = 180_000;
export async function runFault(fault: Fault, opts: { app: string; engine: Cell['engine']; headless: boolean; agents: number; calmMs: number; pauseMs: number }): Promise<FaultResult> {
  const dir = mkdtempSync(join(tmpdir(), 'wm-faults-')), site = new RecordSite(), result: FaultResult = { fault, engine: opts.engine, agents: opts.agents, ok: false, pauseSeconds: fault === 'browser lost' ? 0 : opts.pauseMs / 1000, before: 0 };
  let instance: Instance | undefined, running = true;
  try {
    await site.open();
    const waymark = instance = await Instance.start({ app: opts.app, engine: opts.engine, dir, headless: opts.headless });
    const agents = Array.from({ length: opts.agents }, (_, i) => new RecordAgent(i, () => waymark.base, site)), working = agents.map(agent => agent.run(() => running));
    await sleep(opts.calmMs);
    result.before = agents.reduce((sum, agent) => sum + agent.done.length, 0);
    await inject(fault, waymark, site, opts.pauseMs);
    const ended = performance.now(), back = () => agents.map(agent => agent.done.find(item => item.from >= ended)?.at).filter(at => at !== undefined);
    while (back().length < agents.length && performance.now() - ended < LIMIT_MS) await sleep(200);
    await sleep(5000);
    running = false;
    await Promise.race([Promise.all(working), sleep(70_000)]);
    const times = back().map(at => Math.round(at - ended)), errors: Record<string, number> = {};
    for (const agent of agents) for (const [name, n] of Object.entries(agent.errors)) errors[name] = (errors[name] ?? 0) + n;
    const records = compare(agents.flatMap(agent => agent.done.map(item => item.id)), site.saved);
    Object.assign(result, { recoveryMs: { ...(times.length ? { first: Math.min(...times), last: Math.max(...times) } : {}), recovered: times.length }, records, errors, ok: times.length === agents.length && !records.lost.length && !records.duplicated.length });
  } catch (error) { result.error = (error as Error).message.split('\n')[0]; }
  finally {
    running = false;
    instance?.stop();
    await site.close().catch(() => undefined);
    await sleep(1000);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* Chromium lets go of it later */ }
  }
  return result;
}

export function faultReport(manifest: Record<string, unknown>, results: FaultResult[]): string {
  const seconds = (ms: number | undefined) => ms === undefined ? `not within ${LIMIT_MS / 1000}` : (ms / 1000).toFixed(1);
  return ['# Faults', '', `${madeWith(manifest)}. Started ${manifest.startedAt}. One run each; recovery times of single runs vary.`, '', 'Each agent saves numbered records without a pause. Recovery: from the end of the fault to the first record that an agent saved by a try begun after it. With `service down` it holds the start of Waymark and the time an MCP client waits for an answer that will not come (60 s at most).', '',
    '| Fault | Engine | Agents | Pause s | Back at work: first / last s | Agents back | Records saved | Lost | Saved twice | What the agents were told |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---|',
    ...results.map(row => `| ${row.fault} | ${row.engine} | ${row.agents} | ${row.pauseSeconds} | ${row.error ? `failed: ${row.error}` : `${seconds(row.recoveryMs?.first)} / ${row.recoveryMs?.recovered === row.agents ? seconds(row.recoveryMs.last) : `not within ${LIMIT_MS / 1000}`}`} | ${row.recoveryMs?.recovered ?? 0}/${row.agents} | ${row.records?.saved ?? 0} | ${row.records?.lost.length ?? 'n/a'} | ${row.records?.duplicated.length ?? 'n/a'} | ${Object.entries(row.errors ?? {}).map(([name, n]) => `${name.replaceAll('|', '/')} ×${n}`).join(', ')} |`), '',
    ...Object.entries(FAULTS).map(([name, text]) => `- ${name}: ${text}`), '- Lost: an agent was told that the record is saved, and the site has none.', ''].join('\n');
}

export async function main(argv: readonly string[]): Promise<number> {
  const names = argument(argv, 'faults')?.split(',') as Fault[] | undefined ?? Object.keys(FAULTS) as Fault[], strange = names.filter(name => !Object.hasOwn(FAULTS, name));
  if (strange.length) { console.error(`--faults takes ${Object.keys(FAULTS).join(', ')}`); return 2; }
  const engines = (argument(argv, 'engines') ?? 'server').split(',') as Array<Cell['engine']>, agents = Number(argument(argv, 'agents') ?? 3), headless = argv.includes('--headless'), pause = Number(argument(argv, 'pause') ?? 20), calm = Number(argument(argv, 'calm') ?? 30);
  const app = resolve(argument(argv, 'app') ?? REPO), out = resolve(argument(argv, 'out') ?? join(REPO, 'benchmarks/concurrency/results/faults')), manifest = manifestOf({ headless, agents, pauseSeconds: pause, startedAt: new Date().toISOString() }), results: FaultResult[] = [];
  mkdirSync(out, { recursive: true });
  for (const engine of engines) for (const fault of names) {
    const result = await runFault(fault, { app, engine, headless, agents, calmMs: calm * 1000, pauseMs: pause * 1000 });
    results.push(result);
    console.error(`${result.ok ? 'ok ' : 'NOT'} ${engine}, ${fault}: ${result.error ?? JSON.stringify({ ...result.recoveryMs, lost: result.records?.lost.length, twice: result.records?.duplicated.length })}`);
    writeFileSync(join(out, 'faults.json'), JSON.stringify({ manifest, results }, null, 1) + '\n'); writeFileSync(join(out, 'faults.md'), faultReport(manifest, results));
  }
  return results.every(row => row.ok) ? 0 : 1;
}
