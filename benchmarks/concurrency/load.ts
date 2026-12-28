import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Observation } from './stats.js';

/** An ordinary page with some script. It tells the server what was typed into it, so that a text in the wrong tab is seen without asking Waymark. */
const rows = Array.from({ length: 250 }, (_, i) => `<tr><td>${i}</td><td><a href="/p?x=${i}">Record ${i}</a></td><td>${'lorem ipsum dolor sit amet '.repeat(4)}</td></tr>`).join('');
const html = (path: string) => `<!doctype html><title>Bench ${path}</title><script src="/app.js?${Math.random()}"></script><h1>${path}</h1><button onclick="this.nextElementSibling.textContent='done'">Run</button><p>idle</p><input aria-label="Name" oninput="clearTimeout(window.t); window.t = setTimeout(() => navigator.sendBeacon('/typed' + location.pathname, this.value), 150)"><table>${rows}</table>`;
const SCRIPT = 'for (let t = performance.now(); performance.now() - t < 15;) document.title = document.title;';

export class BenchSite {
  /** Texts by the page they were typed into. */
  readonly typed: Array<{ page: string; text: string }> = [];
  private server!: Server;
  port = 0;
  async open(port = this.port): Promise<void> {
    this.server = createServer((req, res) => {
      const path = new URL(req.url!, 'http://x').pathname;
      if (path === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(SCRIPT); return; }
      if (path.startsWith('/typed/')) { let text = ''; req.on('data', part => { text += part; }).on('end', () => { this.typed.push({ page: path.slice(7), text }); res.end(); }); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html(path));
    });
    await new Promise<void>((done, fail) => { this.server.once('error', fail); this.server.listen(port, '127.0.0.1', done); });
    this.port = (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> { this.server.closeAllConnections(); await new Promise(done => this.server.close(done)); }
  /** Texts that carry the name of another agent than the page's. */
  strays(): number { return this.typed.filter(item => /^a\d+ t/.test(item.text) && item.text.split(' ')[0] !== `a${item.page.replace('agent-', '')}`).length; }
}

export const CALL_LIMIT_MS = 60_000;
export class Measures {
  /** `keep`: hold every single time. A run of days counts only. */
  constructor(private readonly keep = true) {}
  steps = 0; right = 0; attempts = 0;
  readonly failed: Record<string, number> = {};
  readonly calls: Record<string, Observation[]> = {};
  /** Turns from when they were due to their end. */
  readonly turns: Observation[] = [];
  /** How long each act waited for others, by what for. */
  readonly waits: Observation[] = [];
  readonly wrong: string[] = [];
  note(name: string, item: Observation): void { if (this.keep) (this.calls[name] ??= []).push(item); }
  turn(item: Observation): void { if (this.keep) this.turns.push(item); }
  wait(item: Observation): void { if (this.keep) this.waits.push(item); }
  fail(error: any): void { const key = error?.code ?? String(error?.message ?? error).slice(0, 60); this.failed[key] = (this.failed[key] ?? 0) + 1; }
}

const isTimeout = (error: any) => error?.code === 'TIMEOUT' || error?.code === -32001 || /timed out/i.test(String(error?.message));

export class Agent {
  page = 0;
  private client?: Client;
  constructor(readonly index: number, private readonly base: string, private readonly site: BenchSite) {}

  async connect(): Promise<void> {
    await this.client?.close().catch(() => undefined);
    this.client = new Client({ name: 'bench-agent', version: '1.0' });
    await this.client.connect(new StreamableHTTPClientTransport(new URL(`${this.base}/mcp`)));
  }
  async close(): Promise<void> { await this.client?.close().catch(() => undefined); }

  async call(name: string, args: Record<string, unknown>, into?: Measures): Promise<any> {
    const from = performance.now(), label = String(args.kind ?? name);
    try {
      const answer = await this.client!.callTool({ name, arguments: args }, undefined, { timeout: CALL_LIMIT_MS }), text = (answer.content as Array<{ text: string }>)[0].text;
      const end = text.lastIndexOf('\n[END_UNTRUSTED'), body = JSON.parse(end < 0 ? text : text.slice(text.indexOf('\n') + 1, end));
      if (answer.isError) throw Object.assign(new Error(body.error), { code: body.code });
      into?.note(label, { ms: performance.now() - from });
      return body;
    } catch (error) {
      // One that ran out of time took at least this long, and is no sample of the others' times.
      if (isTimeout(error)) into?.note(label, { ms: performance.now() - from, cut: true });
      throw error;
    }
  }

  async open(): Promise<void> {
    await this.connect();
    const tab = await this.call('tabs', { action: 'new', url: this.url('open') });
    this.page = tab.id ?? tab.page;
  }
  private url(turn: number | string): string { return `http://127.0.0.1:${this.site.port}/agent-${this.index}?turn=${turn}`; }

  /** Open, look, and for one that writes: press, type and check; then read. */
  async turn(turn: number, writes: boolean, into: Measures): Promise<void> {
    const page = this.page;
    await this.call('navigate', { page, url: this.url(turn) }, into); into.steps++;
    const { refs } = await this.call('snapshot', { page }, into); into.steps++;
    if (writes) {
      const ref = (name: string) => Object.entries(refs as Record<string, { name: string }>).find(([, item]) => item.name === name)?.[0], text = `a${this.index} t${turn}`;
      into.attempts++;
      for (const args of [{ kind: 'click', ref: ref('Run') }, { kind: 'fill', fields: [{ ref: ref('Name'), value: text }] }]) {
        const { inputLock } = await this.call('act', { page, ...args }, into);
        into.wait({ ms: Object.values((inputLock?.waitedMs ?? {}) as Record<string, number>).reduce((sum, ms) => sum + ms, 0) });
        into.steps++;
      }
      const { result: seen } = await this.call('evaluate', { page, expression: '[location.pathname, document.querySelector("p").textContent, document.querySelector("input").value].join()' });
      if (seen === `/agent-${this.index},done,${text}`) into.right++; else if (into.wrong.length < 20) into.wrong.push(`${text}: ${seen}`);
    }
    await this.call('read', { page }, into); into.steps++;
  }
}

export interface LoadPlan { writes(index: number): boolean; /** Times at which turns are due; without them the next turn begins when the last has ended. */ due?(index: number): number[] }
/** Works until `running` says stop, and says how many turns it began. `into` can change on the way: what was measured while warming up is thrown away. */
export async function work(agent: Agent, plan: LoadPlan, running: () => boolean, into: () => Measures, startedAt: () => number): Promise<number> {
  const writes = plan.writes(agent.index), due = plan.due?.(agent.index);
  let turn = 0;
  for (; running() && (!due || turn < due.length); turn++) {
    if (due) { while (running() && startedAt() + due[turn] > performance.now()) await sleep(Math.min(50, Math.max(1, startedAt() + due[turn] - performance.now()))); if (!running()) return turn; }
    const from = due ? startedAt() + due[turn] : performance.now(), measures = into();
    try { await agent.turn(turn, writes, measures); measures.turn({ ms: performance.now() - from }); }
    catch (error) {
      if (isTimeout(error)) measures.turn({ ms: performance.now() - from, cut: true });
      if (!running()) return turn + 1;
      measures.fail(error);
      await sleep(300);
    }
  }
  return turn;
}
