import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { argument, madeWith, manifestOf, REPO } from '../shared/manifest.js';
import { runCell, type CellResult } from './cell.js';
import { ARRIVALS, COMPARED, ENGINES, LOADS, planMatrix, type Cell, type MatrixOptions } from './plan.js';
import { showQuantile, type Spread } from './stats.js';

/** The matrix of the issue: about ten hours. `--smoke` is a check that it runs. */
const FULL: MatrixOptions = { engines: [...COMPARED], agents: [1, 10, 30], ledgers: [0, 100], loads: [...LOADS], arrivals: [...ARRIVALS], repetitions: 3, seed: 'waymark-149' };
const SMOKE: MatrixOptions = { ...FULL, engines: ['server'], agents: [1, 3], ledgers: [0], arrivals: ['closed'], repetitions: 1 };

const middle = (values: number[]): number | undefined => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[sorted.length >> 1] : undefined; };
const range = (values: Array<number | undefined>, digits = 0): string => { const known = values.filter(value => value !== undefined); return known.length ? `${middle(known)!.toFixed(digits)}${known.length > 1 ? ` (${Math.min(...known).toFixed(digits)} to ${Math.max(...known).toFixed(digits)})` : ''}` : 'n/a'; };
const each = (rows: CellResult[], pick: (row: CellResult) => Spread | undefined, q: 'p50' | 'p90' | 'p99') => rows.map(row => { const item = pick(row); return item ? showQuantile(item[q]) : 'n/a'; }).join('; ');

export function summary(manifest: Record<string, unknown>, results: CellResult[], planned: number): string {
  const groups = new Map<string, CellResult[]>();
  for (const row of results) { const key = JSON.stringify([row.cell.engine, row.cell.agents, row.cell.ledgerMiB, row.cell.load, row.cell.arrival]); groups.set(key, [...groups.get(key) ?? [], row]); }
  const ordered = [...groups].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })), failed = results.filter(row => !row.ok);
  const line = ([key, rows]: [string, CellResult[]]) => {
    const [engine, agents, ledger, load, arrival] = JSON.parse(key) as string[], good = rows.filter(row => row.ok), sum = (pick: (row: CellResult) => number | undefined) => good.reduce((total, row) => total + (pick(row) ?? 0), 0);
    return `| ${engine} | ${agents} | ${ledger} | ${load} | ${arrival} | ${good.length}/${rows.length} | ${range(good.map(row => row.stepsPerMinute))} | ${sum(row => row.right)}/${sum(row => row.attempts)} | ${sum(row => row.strays)} | ${range(good.map(row => row.loopDelayMs?.p90), 1)} | ${range(good.map(row => row.loopDelayMs?.p99), 1)} | ${each(good, row => row.turnMs, 'p50')} | ${each(good, row => row.turnMs, 'p90')} | ${good.reduce((n, row) => n + (row.turnMs?.cut ?? 0), 0)} | ${each(good, row => row.laneWaitMs, 'p90')} | ${each(good, row => row.switchFirstFrameMs, 'p50')} | ${each(good, row => row.switchFirstFrameMs, 'p90')} | ${range(good.map(row => row.memoryMb))} |`;
  };
  return [
    '# Concurrency matrix', '', `${madeWith(manifest)}. ${manifest.headless ? 'The browser of `server` has no window. ' : ''}${results.length} of ${planned} runs, each on a new process and a new profile: ${Number(manifest.warmupSeconds)} s to warm up, ${Number(manifest.measureSeconds)} s measured. Seed \`${manifest.seed}\`. Started ${manifest.startedAt}.`, '',
    'A turn opens a page, takes a snapshot and reads it; one that writes also presses a button, types a text and checks both. `mixed`: every third agent writes. `closed`: the next turn begins when the last has ended. `open`: turns are due at random times, on average every ' + `${Number(manifest.everySeconds)} s, and are timed from when they were due.`, '',
    '| Engine | Agents | Ledger MiB | Load | Arrival | Runs | Steps/min | Input right | In a wrong page | Event loop P90 ms | P99 ms | Turn P50 ms | Turn P90 ms | Turns cut off | Lane wait P90 ms | Switch to first frame P50 ms | P90 ms | Memory MB |',
    '|---|---:|---:|---|---|---:|---:|---:|---:|---:|---:|---|---|---:|---|---|---|---:|', ...ordered.map(line), '',
    '- Rates, event loop and memory: median of the runs, with the smallest and largest. Quantiles: one value for each run.',
    '- A quantile needs ten observations beyond it (P90: 100, P99: 1000); with fewer it says how many there were. `≥`: calls that ran out of time (60 s; tab switches 10 s) count as at least that long, and the quantile falls on or after one.',
    `- Event loop delay of the main process, by its own timer with a resolution of ${results.find(row => row.loopDelayMs)?.loopDelayMs?.resolutionMs ?? 10} ms, which is subtracted.`, '- Lane wait: how long an action waited for actions in other tabs.', '- Tab switches: from the call of the window to the first frame that the page draws once its view is shown; for `chrome`, the live view of it. `server` has no window.', '',
    ...(failed.length ? ['## Runs that failed', '', ...failed.map(row => `- ${row.cell.id}: ${row.error?.split('\n')[0]}`), ''] : [])
  ].join('\n');
}

function optionsFrom(argv: readonly string[]): MatrixOptions {
  const base = argv.includes('--smoke') ? SMOKE : FULL, list = (name: string) => argument(argv, name)?.split(',');
  return { engines: list('engines') ?? base.engines, agents: list('agents')?.map(Number) ?? base.agents, ledgers: list('ledgers')?.map(Number) ?? base.ledgers, loads: list('loads') ?? base.loads, arrivals: list('arrivals') ?? base.arrivals, repetitions: Number(argument(argv, 'repetitions') ?? base.repetitions), seed: argument(argv, 'seed') ?? base.seed };
}

export async function main(argv: readonly string[]): Promise<number> {
  const smoke = argv.includes('--smoke'), opts = optionsFrom(argv), cells = planMatrix(opts), seconds = (name: string, fallback: number) => Number(argument(argv, name) ?? fallback);
  const unknown = [...opts.engines.filter(name => !(ENGINES as readonly string[]).includes(name)), ...opts.loads.filter(name => !(LOADS as readonly string[]).includes(name)), ...opts.arrivals.filter(name => !(ARRIVALS as readonly string[]).includes(name))];
  if (unknown.length) { console.error(`Unknown: ${unknown.join(', ')}. Engines: ${ENGINES.join(', ')}; loads: ${LOADS.join(', ')}; arrivals: ${ARRIVALS.join(', ')}.`); return 2; }
  const app = resolve(argument(argv, 'app') ?? REPO), out = resolve(argument(argv, 'out') ?? join(REPO, 'benchmarks/concurrency/results/latest')), headless = argv.includes('--headless') || smoke;
  const warmup = seconds('warmup', smoke ? 5 : 30), measure = seconds('seconds', smoke ? 20 : 120), every = seconds('every', 15), runs = join(out, 'runs'), file = join(out, 'manifest.json');
  if (argv.includes('--plan')) { for (const cell of cells) console.log(cell.id); console.log(`${cells.length} runs, about ${Math.ceil(cells.length * (warmup + measure + 45) / 60)} minutes`); return 0; }
  const settings = { ...opts, headless, warmupSeconds: warmup, measureSeconds: measure, everySeconds: every };
  mkdirSync(runs, { recursive: true });
  // The same command goes on where a run was stopped. With other settings the numbers would not belong together.
  const earlier = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> : undefined, manifest = earlier ?? manifestOf({ ...settings, engineOf: 'dist of this commit', startedAt: new Date().toISOString() });
  const differs = earlier && [...Object.keys(settings), 'commit'].filter(name => JSON.stringify(earlier[name]) !== JSON.stringify((name === 'commit' ? manifestOf() : settings as Record<string, unknown>)[name]));
  if (differs?.length) { console.error(`${out} holds a run with another ${differs.join(', ')}. Name another folder with --out.`); return 2; }
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  const save = () => { const results = readRuns(runs, cells); writeFileSync(join(out, 'summary.md'), summary(manifest, results, cells.length)); return results; };
  for (const [i, cell] of cells.entries()) {
    const path = join(runs, `${cell.id}.json`);
    // A run that failed is tried again; one that has a result stays as it is.
    if (existsSync(path) && (JSON.parse(readFileSync(path, 'utf8')) as CellResult).ok) continue;
    console.error(`${i + 1}/${cells.length} ${cell.id}`);
    const result = await runCell(cell, { app, headless, warmupMs: warmup * 1000, measureMs: measure * 1000, everyMs: every * 1000, seed: opts.seed });
    writeFileSync(path, JSON.stringify(result, null, 1) + '\n');
    console.error(result.ok ? `   ${result.stepsPerMinute} steps/min, input ${result.right}/${result.attempts}, event loop P90 ${result.loopDelayMs?.p90} ms` : `   failed: ${result.error?.split('\n')[0]}`);
    save();
  }
  const results = save();
  console.error(`Wrote ${join(out, 'summary.md')}`);
  return results.length === cells.length && results.every(row => row.ok && !row.strays) ? 0 : 1;
}

const readRuns = (dir: string, cells: readonly Cell[]): CellResult[] => { const names = new Set(cells.map(cell => `${cell.id}.json`)); return readdirSync(dir).filter(name => names.has(name)).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as CellResult); };
