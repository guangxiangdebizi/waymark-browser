import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { argument, madeWith, manifestOf, REPO } from '../shared/manifest.js';
import { Instance, killBrowsers } from './instance.js';
import { ledgerBytes, seedLedger } from './ledger.js';
import { Agent, BenchSite, Measures, work } from './load.js';
import type { Cell } from './plan.js';
import { processTree } from './processes.js';
import { growth } from './stats.js';

/**
 * Many agents for days, with a sample every so often. The run is a folder: the same command goes on in it after the
 * sampler, Waymark or the computer had stopped, and every gap is written down with its reason.
 */
export interface Sample { at: string; /** Hours that Waymark has worked in this run, without the gaps. */ hours: number; segment: number; stepsPerMinute: number; failed: number; failures: Record<string, number>; attempts: number; right: number; strays: number; privateMb?: number; handles?: number; processes?: number; ledgerMiB: number; loopP90Ms?: number; breakers?: Record<string, number> }
export interface Gap { from: string; to: string; minutes: number; reason: string; segment: number }
interface State { schema: 'wm-longrun/1'; manifest: Record<string, unknown>; hours: number; engine: Cell['engine']; agents: number; sampleMinutes: number; workedMs: number; segment: number; aliveAt: string; /** The Waymark of the last life, to end it if the sampler was killed and it was not. */ waymark?: { pid: number; port: number }; /** Why it stopped last, if it could still say so. */ stopped?: string; finishedAt?: string }

const UNKNOWN = 'the sampler ended without a word: it was killed, or the computer went down';
/** What the last life of this run left behind. */
export function gapAfter(state: Pick<State, 'aliveAt' | 'stopped' | 'segment'>, now: Date): Gap {
  return { from: state.aliveAt, to: now.toISOString(), minutes: minutesBetween(state.aliveAt, now), reason: state.stopped ?? UNKNOWN, segment: state.segment };
}
const minutesBetween = (from: string, to: Date) => Math.round((to.getTime() - Date.parse(from)) / 6000) / 10;

const readLines = <T>(file: string): T[] => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as T]; } catch { return []; } }) : [];

export function longRunReport(state: Pick<State, 'manifest' | 'hours' | 'engine' | 'agents' | 'workedMs' | 'finishedAt'>, samples: Sample[], gaps: Gap[]): string {
  // Each start of Waymark begins with less memory; a line through several of them would show a growth that is none.
  const segments = [...new Set(samples.map(item => item.segment))], longest = segments.map(id => samples.filter(item => item.segment === id)).sort((a, b) => b.length - a.length)[0] ?? [];
  const slope = (pick: (item: Sample) => number | undefined, unit: string) => { const g = growth(longest.flatMap(item => { const value = pick(item); return value === undefined ? [] : [{ hours: item.hours, value }]; })); return 'missing' in g ? `n/a (${g.missing})` : `${g.medianSlope.toFixed(2)} ${unit} an hour (least squares ${g.leastSquares.toFixed(2)}, ${g.points} samples over ${g.hours.toFixed(1)} h)`; };
  const sum = (pick: (item: Sample) => number) => samples.reduce((total, item) => total + pick(item), 0), failures: Record<string, number> = {};
  for (const item of samples) for (const [name, n] of Object.entries(item.failures)) failures[name] = (failures[name] ?? 0) + n;
  const value = (item: number | undefined) => item ?? 'n/a', worked = state.workedMs / 3_600_000;
  return ['# Long run', '', `${madeWith(state.manifest)}. ${state.agents} agents, engine ${state.engine}. ${worked.toFixed(1)} of ${state.hours} hours worked${state.finishedAt ? '' : ' so far'}, ${samples.length} samples, ${gaps.length} interruptions. Started ${state.manifest.startedAt}.`, '',
    `- Private memory of Waymark and its browser: ${slope(item => item.privateMb, 'MB')}.`, `- Handles: ${slope(item => item.handles, '')}.`, `- Processes: ${slope(item => item.processes, '')}.`, `- Steps per minute: ${slope(item => item.stepsPerMinute, '')}.`,
    `- Input that arrived in its page: ${sum(item => item.right)} of ${sum(item => item.attempts)}; in a wrong page: ${sum(item => item.strays)}.`, `- Failed turns: ${sum(item => item.failed)}${Object.keys(failures).length ? ` (${Object.entries(failures).map(([name, n]) => `${name} ×${n}`).join(', ')})` : ''}.`, '',
    'Growth is the median of the slopes between all pairs of samples, within the longest time without an interruption.', '',
    '| Hours | Steps/min | Failed | Memory MB | Handles | Processes | Ledger MiB | Event loop P90 ms | Circuits |', '|---:|---:|---:|---:|---:|---:|---:|---:|---|',
    ...samples.map(item => `| ${item.hours.toFixed(2)} | ${item.stepsPerMinute} | ${item.failed} | ${value(item.privateMb)} | ${value(item.handles)} | ${value(item.processes)} | ${item.ledgerMiB} | ${value(item.loopP90Ms)} | ${Object.entries(item.breakers ?? {}).map(([name, n]) => `${name} ${n}`).join(', ') || 'none'} |`), '',
    ...(gaps.length ? ['## Interruptions', '', '| From | Minutes | Reason |', '|---|---:|---|', ...gaps.map(gap => `| ${gap.from} | ${gap.minutes} | ${gap.reason} |`), ''] : [])].join('\n');
}

const HEARTBEAT_MS = 5000;

class LongRun {
  private readonly site = new BenchSite();
  private instance!: Instance;
  private into = new Measures(false);
  /** What earlier samples of this life have reported already. A turn that was under way then is in the next one. */
  private told = { steps: 0, attempts: 0, right: 0, failed: {} as Record<string, number> };
  private stop?: string;
  constructor(private readonly out: string, private readonly state: State, private readonly app: string, private readonly headless: boolean) {}
  private file(name: string): string { return join(this.out, name); }
  /** In one step, so that a power cut leaves the old state or the new one. */
  private save(): void { writeFileSync(this.file('state.tmp'), JSON.stringify(this.state, null, 1) + '\n'); renameSync(this.file('state.tmp'), this.file('state.json')); }
  private gap(gap: Gap): void { appendFileSync(this.file('gaps.jsonl'), JSON.stringify(gap) + '\n'); console.error(`Interruption of ${gap.minutes} min: ${gap.reason}`); }
  report(): void { writeFileSync(this.file('report.md'), longRunReport(this.state, readLines<Sample>(this.file('samples.jsonl')), readLines<Gap>(this.file('gaps.jsonl')))); }

  /** Ends when the hours are full or somebody stops it. What ends Waymark meanwhile is written down, and Waymark is started again. */
  async run(): Promise<number> {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { this.stop = `stopped by ${signal}`; });
    await this.site.open();
    let retries = 0;
    try {
      while (!this.stop && this.state.workedMs < this.state.hours * 3_600_000) {
        const worked = this.state.workedMs;
        this.state.segment++; this.state.stopped = undefined; this.state.aliveAt = new Date().toISOString(); this.save();
        const reason = await this.life().catch(error => `Waymark could not work: ${(error as Error).message.split('\n')[0]}`);
        this.instance?.stop();
        if (this.stop || !reason) break;
        this.gap({ from: this.state.aliveAt, to: new Date().toISOString(), minutes: minutesBetween(this.state.aliveAt, new Date()), reason, segment: this.state.segment });
        this.state.aliveAt = new Date().toISOString();
        // One that never gets to work again is not started for days.
        retries = this.state.workedMs > worked + 60_000 ? 0 : retries + 1;
        if (retries >= 5) { this.stop = `Waymark did not come back: ${reason}`; break; }
        await sleep(5000 * (retries + 1));
      }
    } finally {
      this.instance?.stop();
      await this.site.close().catch(() => undefined);
      if (this.stop) this.state.stopped = this.stop; else this.state.finishedAt = new Date().toISOString();
      this.save(); this.report();
    }
    console.error(this.stop ? `${this.stop}. The same command goes on in ${this.out}.` : `Finished. Wrote ${this.file('report.md')}`);
    return this.stop ? 3 : 0;
  }

  /** One life of the Waymark process. Undefined when the hours are full. */
  private async life(): Promise<string | undefined> {
    const { state } = this, dir = this.file('data'), instance = this.instance = await Instance.start({ app: this.app, engine: state.engine, dir, headless: this.headless });
    await instance.main.eval(`(() => { const { monitorEventLoopDelay } = process.getBuiltinModule('node:perf_hooks'); globalThis.__lag = monitorEventLoopDelay({ resolution: 10 }); __lag.enable(); return 0; })()`);
    const agents = Array.from({ length: state.agents }, (_, i) => new Agent(i, instance.base, this.site));
    for (const agent of agents) for (let attempt = 0; ; attempt++) try { await agent.open(); break; } catch (error) { if (attempt >= 10 || instance.exit) throw error; await sleep(1000); }
    state.waymark = { pid: instance.child.pid!, port: instance.port }; this.save();
    let running = true;
    this.into = new Measures(false); this.told = { steps: 0, attempts: 0, right: 0, failed: {} }; this.site.typed.length = 0;
    const working = agents.map(agent => work(agent, { writes: () => true }, () => running, () => this.into, () => 0));
    try {
      const every = state.sampleMinutes * 60_000;
      for (let last = Date.now(), sampledAt = Date.now(), sampledWork = state.workedMs; ;) {
        await sleep(HEARTBEAT_MS);
        const now = Date.now();
        if (instance.exit) return `Waymark ended with ${instance.exit.signal ?? `code ${instance.exit.code}`} (data/app.log)`;
        // A timer that comes minutes late was not running: the computer slept, or this process was stopped.
        if (now - last > HEARTBEAT_MS + 60_000) this.gap({ from: new Date(last).toISOString(), to: new Date(now).toISOString(), minutes: minutesBetween(new Date(last).toISOString(), new Date(now)), reason: 'nothing ran: the computer slept or the sampler was suspended', segment: state.segment });
        else state.workedMs += now - last;
        last = now; state.aliveAt = new Date(now).toISOString(); this.save();
        const full = state.workedMs >= state.hours * 3_600_000;
        if (this.stop || full || state.workedMs - sampledWork >= every) { await this.sample((now - sampledAt) / 60_000); sampledAt = Date.now(); sampledWork = state.workedMs; last = Date.now(); }
        if (this.stop || full) return undefined;
      }
    } finally { running = false; await Promise.race([Promise.all(working), sleep(15_000)]); for (const agent of agents) void agent.close(); }
  }

  private async sample(minutes: number): Promise<void> {
    const { state, instance, into, told } = this;
    const done = { steps: into.steps - told.steps, attempts: into.attempts - told.attempts, right: into.right - told.right, failed: Object.fromEntries(Object.entries(into.failed).map(([name, n]) => [name, n - (told.failed[name] ?? 0)]).filter(([, n]) => n as number > 0)) as Record<string, number> };
    this.told = { steps: into.steps, attempts: into.attempts, right: into.right, failed: { ...into.failed } };
    const used = await processTree(instance.child.pid!).catch(() => undefined), p90 = await instance.main.eval<number>('(() => { const at = __lag.percentile(90); __lag.reset(); return at; })()').catch(() => undefined);
    const profiles = await fetch(`${instance.base}/api/profiles/health`).then(reply => reply.json() as Promise<{ profiles?: Array<{ egress?: Array<{ state: string }> }> }>).catch(() => undefined), breakers: Record<string, number> = {};
    for (const profile of profiles?.profiles ?? []) for (const item of Array.isArray(profile.egress) ? profile.egress : []) breakers[item.state] = (breakers[item.state] ?? 0) + 1;
    const strays = this.site.strays(), sample: Sample = {
      at: new Date().toISOString(), hours: Math.round(state.workedMs / 3600) / 1000, segment: state.segment, stepsPerMinute: Math.round(done.steps / Math.max(minutes, 1 / 60)),
      failed: Object.values(done.failed).reduce((sum, n) => sum + n, 0), failures: done.failed, attempts: done.attempts, right: done.right, strays,
      ...(used ? { privateMb: used.privateMb, handles: used.handles, processes: used.processes } : {}), ledgerMiB: Math.round(ledgerBytes(instance.auditDir) / 1024 ** 2 * 10) / 10,
      ...(p90 === undefined ? {} : { loopP90Ms: Math.round(Math.max(0, p90 / 1e6 - 10) * 10) / 10 }), breakers
    };
    // Kept in this process for days otherwise.
    this.site.typed.length = 0;
    appendFileSync(this.file('samples.jsonl'), JSON.stringify(sample) + '\n');
    console.error(`${sample.hours.toFixed(2)} h: ${sample.stepsPerMinute} steps/min, ${sample.failed} failed, ${sample.privateMb ?? '?'} MB, ${sample.handles ?? '?'} handles`);
    this.report();
  }
}

/** A Waymark that outlived its sampler still holds the folders. It is ended only if it says that it is the one. */
async function endLeftOver(state: State, dir: string): Promise<void> {
  const said = state.waymark && await fetch(`http://127.0.0.1:${state.waymark.port}/health`).then(reply => reply.json() as Promise<{ pid?: number }>).catch(() => undefined);
  if (state.waymark && said?.pid === state.waymark.pid) { try { process.kill(state.waymark.pid, 'SIGKILL'); } catch { /* gone meanwhile */ } }
  await killBrowsers(join(dir, 'profile'));
  await sleep(1000);
}

export async function main(argv: readonly string[]): Promise<number> {
  const number = (name: string, fallback: number) => Number(argument(argv, name) ?? fallback), out = resolve(argument(argv, 'out') ?? join(REPO, 'benchmarks/concurrency/results/longrun')), file = join(out, 'state.json'), app = resolve(argument(argv, 'app') ?? REPO), headless = argv.includes('--headless');
  mkdirSync(out, { recursive: true });
  let state: State;
  if (existsSync(file)) {
    state = JSON.parse(readFileSync(file, 'utf8')) as State;
    if (state.finishedAt) { console.error(`${out} holds a finished run. Name another folder with --out.`); return 2; }
    const { commit } = manifestOf();
    if (commit !== state.manifest.commit) { console.error(`This run began on ${state.manifest.commit} and dist would now be of ${commit}. Go on with that commit, or begin another run with --out.`); return 2; }
    await endLeftOver(state, join(out, 'data'));
    const gap = gapAfter(state, new Date());
    appendFileSync(join(out, 'gaps.jsonl'), JSON.stringify(gap) + '\n');
    console.error(`Going on after ${(state.workedMs / 3_600_000).toFixed(2)} hours; interrupted for ${gap.minutes} min: ${gap.reason}`);
  } else {
    const hours = number('hours', 72), agents = number('agents', 30), sampleMinutes = number('sample', 60), seedMiB = number('ledger', 100), engine = (argument(argv, 'engine') ?? 'chrome') as Cell['engine'];
    const seeded = await seedLedger(join(out, 'data', 'audit'), join(out, 'data', 'tasks'), seedMiB);
    state = { schema: 'wm-longrun/1', manifest: manifestOf({ headless, seededBytes: seeded, startedAt: new Date().toISOString() }), hours, engine, agents, sampleMinutes, workedMs: 0, segment: 0, aliveAt: new Date().toISOString() };
  }
  const code = await new LongRun(out, state, app, headless).run();
  // The folders of the run are large and hold nothing that the report needs.
  if (code === 0 && !argv.includes('--keep-data')) try { rmSync(join(out, 'data'), { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch { /* left there */ }
  return code;
}
