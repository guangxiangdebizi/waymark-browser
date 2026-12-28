import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Instance } from './instance.js';
import { ledgerBytes, seedLedger } from './ledger.js';
import { Agent, BenchSite, Measures, work, type LoadPlan } from './load.js';
import { arrivals, type Cell } from './plan.js';
import { processTree } from './processes.js';
import { spread, type Observation, type Spread } from './stats.js';
import { measureSwitches } from './switches.js';

export interface CellOptions { app: string; headless: boolean; warmupMs: number; measureMs: number; everyMs: number; seed: string }
export interface CellResult {
  cell: Cell; startedAt: string; ok: boolean; error?: string;
  ledgerBytes?: number; opensMs?: number;
  /** The interval of the timer is subtracted; `resolutionMs` is the finest difference it can show. */
  loopDelayMs?: { resolutionMs: number; samples: number; p50?: number; p90?: number; p99?: number; max: number; idleP90?: number };
  stepsPerMinute?: number; turnsPerMinute?: number; attempts?: number; right?: number; strays?: number; wrong?: string[];
  turnMs?: Spread; callMs?: Record<string, Spread>; laneWaitMs?: Spread; notStarted?: number; failed?: Record<string, number>;
  switchShownMs?: Spread; switchFirstFrameMs?: Spread;
  memoryMb?: number; processes?: number;
}

const RESOLUTION = 10;
const LAG = `(() => { const { monitorEventLoopDelay } = process.getBuiltinModule('node:perf_hooks'); globalThis.__lag = monitorEventLoopDelay({ resolution: ${RESOLUTION} }); __lag.enable(); return 0; })()`;
const READ_LAG = `({ samples: __lag.count, p50: __lag.percentile(50), p90: __lag.percentile(90), p99: __lag.percentile(99), max: __lag.max })`;
const ms = (ns: number) => Math.round(Math.max(0, ns / 1e6 - RESOLUTION) * 10) / 10;

async function opened(agent: Agent): Promise<void> {
  for (let attempt = 0; ; attempt++) try { await agent.open(); return; } catch (error) { if (attempt >= 20) throw error; await sleep(500 + 100 * attempt); }
}

/** One clean process: start, warm up, measure, stop. What it needs is made for it and thrown away. */
export async function runCell(cell: Cell, opts: CellOptions): Promise<CellResult> {
  const dir = mkdtempSync(join(tmpdir(), 'wm-matrix-')), site = new BenchSite(), result: CellResult = { cell, startedAt: new Date().toISOString(), ok: false };
  let instance: Instance | undefined, agents: Agent[] = [], running = true;
  const begun = performance.now(), phase = (name: string) => { if (process.env.WM_BENCH_PHASES) console.error(`     ${name}: ${Math.round((performance.now() - begun) / 1000)} s`); };
  try {
    await site.open();
    await seedLedger(join(dir, 'audit'), join(dir, 'tasks'), cell.ledgerMiB);
    instance = await Instance.start({ app: opts.app, engine: cell.engine, dir, headless: opts.headless });
    phase('started');
    const { base, main } = instance;
    await sleep(5000);
    await main.eval(LAG); await sleep(3000);
    const idle = await main.eval(READ_LAG);
    agents = Array.from({ length: cell.agents }, (_, i) => new Agent(i, base, site));
    const from = performance.now();
    await Promise.all(agents.map(opened));
    result.opensMs = Math.round(performance.now() - from);
    result.ledgerBytes = ledgerBytes(instance.auditDir);

    phase('opened');
    let into = new Measures(), started = performance.now(), dues: number[][] = [];
    const open = cell.arrival === 'open', plan: LoadPlan = {
      writes: index => cell.load === 'all-write' || index % 3 === 0,
      ...(open ? { due: (index: number) => dues[index] } : {})
    };
    dues = agents.map(agent => arrivals(`${opts.seed}/${cell.id}/${agent.index}/warm`, opts.everyMs, opts.warmupMs));
    await Promise.all(agents.map(agent => work(agent, plan, () => performance.now() - started < opts.warmupMs, () => into, () => started)));

    phase('warm');
    into = new Measures(); site.typed.length = 0; dues = agents.map(agent => arrivals(`${opts.seed}/${cell.id}/${agent.index}`, opts.everyMs, opts.measureMs));
    await main.eval('__lag.reset()');
    started = performance.now(); running = true;
    const alive = instance, switching = cell.engine !== 'server' ? measureSwitches(alive, `${opts.seed}/${cell.id}`, () => running) : undefined;
    const working = agents.map(agent => work(agent, plan, () => running, () => into, () => started));
    await sleep(opts.measureMs);
    const lag = await main.eval(READ_LAG), elapsed = performance.now() - started, minutes = elapsed / 60_000, measured = into, used = await processTree(alive.child.pid!).catch(() => undefined);
    running = false;
    // The rates are those of the window. A turn that began in it is still timed to its end, or long ones would be missing.
    phase('measured');
    const steps = measured.steps, turns = measured.turns.filter(turn => !turn.cut).length, began = await Promise.race([Promise.all(working), sleep(70_000, undefined)]);
    // Turns that were due and not begun have waited at least until now.
    const late: Observation[] = open && began ? began.flatMap((count, i) => dues[i].slice(count).filter(at => at < elapsed).map(at => ({ ms: elapsed - at, cut: true }))) : [];
    await sleep(500);
    phase('ended');
    const switches = await switching;
    Object.assign(result, {
      ok: true, stepsPerMinute: Math.round(steps / minutes), turnsPerMinute: Math.round(turns / minutes * 10) / 10, attempts: measured.attempts, right: measured.right, strays: site.strays(), wrong: measured.wrong.slice(0, 5),
      loopDelayMs: { resolutionMs: RESOLUTION, samples: lag.samples, p50: ms(lag.p50), p90: ms(lag.p90), ...(lag.samples >= 1000 ? { p99: ms(lag.p99) } : {}), max: ms(lag.max), idleP90: ms(idle.p90) },
      turnMs: spread([...measured.turns, ...late]), callMs: Object.fromEntries(Object.entries(measured.calls).map(([name, list]) => [name, spread(list)])), laneWaitMs: spread(measured.waits), ...(open ? { notStarted: late.length } : {}), failed: measured.failed,
      ...(switches ? { switchShownMs: spread(switches.shown), switchFirstFrameMs: spread(switches.firstFrame) } : {}), ...(used ? { memoryMb: used.privateMb, processes: used.processes } : {})
    } satisfies Partial<CellResult>);
  } catch (error) { result.error = error instanceof Error ? error.stack?.slice(0, 1500) : String(error); }
  finally {
    running = false;
    instance?.stop();
    phase('stopped');
    await Promise.all(agents.map(agent => Promise.race([agent.close(), sleep(2000)])));
    await site.close().catch(() => undefined);
    await sleep(1000);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* Chromium lets go of it later */ }
    phase('cleared');
  }
  return result;
}
