import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FIXTURE_TASKS } from './adapters/fixtureForm.js';
import { ARMS } from './arms.js';
import { loadRunConfig } from './config.js';
import { runControls } from './controls.js';
import { libraryFromRun, validateTransfer } from './libraryFreeze.js';
import type { FrozenLibrary } from './library.js';
import { writePlan, type PlanConfig } from './plan.js';
import { runWorker } from './session.js';
import { writeSummary } from './summarize.js';
import type { ArmId } from './types.js';
import { verifyLedger } from './verifyLedger.js';

/**
 * CLI: plan | run | resume | summarize | verify-ledger | library | controls. See benchmarks/ablation/README.md.
 * summarize writes unit costs only when the ledger verifies as publishable and every request has a known cost.
 *   npx tsx benchmarks/ablation/run.ts plan --out <run> (--config plan.json | --fixture --models scripted --reps 1 --seed s)
 *   npx tsx benchmarks/ablation/run.ts run --run <run> --config run.json [--worker 0 --workers 1] [--limit n]
 */

const USAGE = `usage: run.ts <plan|run|resume|summarize|verify-ledger|library|controls> [options]
  plan          --out <dir> (--config <plan.json> | --fixture [--arms R,L0,...] [--models m1,m2] [--reps n] [--seed s] [--study name])
  run, resume   --run <dir> --config <run.json> [--worker i] [--workers n] [--limit cells]
  summarize     --run <dir> [--require-formal]
  verify-ledger --run <dir> [--publishable]
  library       --from <run dir with captures> --out <candidates.json>
                --candidates <candidates.json> --validated-by <L3 run dir on held-out instances> --out <library.json>
  controls      --run <dir> --config <run.json>`;

function fixturePlan(values: Record<string, string | boolean | undefined>): PlanConfig {
  return {
    study: String(values.study ?? 'wm-146-fixture'), release: 'fixture-1', benchmark: 'fixture',
    tasks: FIXTURE_TASKS.map(task => ({ id: task.id })),
    arms: (values.arms ? String(values.arms).split(',') : ARMS.map(arm => arm.id)) as ArmId[],
    reps: Number(values.reps ?? 1), models: String(values.models ?? 'scripted').split(','), seed: String(values.seed ?? 'wm-146')
  };
}

function captureLibrary(from: string, out: string): void {
  const { library, checks } = libraryFromRun(from, out);
  for (const check of checks) if (!check.ok) console.error(`skip ${check.cell} (${check.attempt_id}): ${check.reason}`);
  sayLibrary(library);
}

function sayLibrary({ path, sha256, file }: FrozenLibrary): void {
  console.log(JSON.stringify({ library: path, sha256, validity: file.validity, scripts: file.entries.map(e => ({ name: e.name, validity: e.validity, inputs: e.inputs, tried: e.transfer.map(t => ({ task_id: t.task_id, result: t.result, reason: t.reason })) })), refused: file.refused }, null, 2));
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, strict: true, options: {
    out: { type: 'string' }, config: { type: 'string' }, run: { type: 'string' }, from: { type: 'string' }, candidates: { type: 'string' }, 'validated-by': { type: 'string' }, fixture: { type: 'boolean' },
    arms: { type: 'string' }, models: { type: 'string' }, reps: { type: 'string' }, seed: { type: 'string' }, study: { type: 'string' },
    worker: { type: 'string' }, workers: { type: 'string' }, limit: { type: 'string' }, publishable: { type: 'boolean' }, 'require-formal': { type: 'boolean' }
  } });
  if (command === 'plan') {
    if (!values.out) throw new Error(USAGE);
    const cfg = values.fixture ? fixturePlan(values) : JSON.parse(readFileSync(String(values.config), 'utf8')) as PlanConfig;
    const file = writePlan(values.out, cfg);
    console.log(JSON.stringify({ plan: values.out, cells: file.count, cells_sha256: file.cells_sha256, seed: cfg.seed }, null, 2));
  } else if (command === 'run' || command === 'resume') {
    if (!values.run || !values.config) throw new Error(USAGE);
    if (command === 'resume' && !existsSync(join(values.run, 'shards'))) throw new Error(`${values.run} has no ledger to resume; use run`);
    const report = await runWorker(values.run, loadRunConfig(values.config), { worker: Number(values.worker ?? 0), workers: Number(values.workers ?? 1), limit: values.limit ? Number(values.limit) : undefined });
    console.log(JSON.stringify(report, null, 2));
  } else if (command === 'summarize') {
    if (!values.run) throw new Error(USAGE);
    const summary = writeSummary(values.run);
    console.log(readFileSync(join(values.run, 'summary.md'), 'utf8'));
    if (!summary.gate.formal) console.log(`DIAGNOSTIC ONLY: ${summary.gate.reasons.join('; ')}`);
    // Review r8 §4.1 (summarize 打印诊断也不等于非零退出): a script that needs a formal result says so and stops here.
    if (values['require-formal'] && !summary.gate.formal) return 1;
  } else if (command === 'verify-ledger') {
    if (!values.run) throw new Error(USAGE);
    // The report, not the whole dataset: its rows are in the run, and its costs are integers JSON has no form for.
    const { ok, mode, problems, warnings, counts, root_sha256 } = verifyLedger(values.run, values.publishable ? 'publishable' : 'recoverable');
    console.log(JSON.stringify({ ok, mode, root_sha256, problems, warnings, counts }, null, 2));
    return ok ? 0 : 1;
  } else if (command === 'library') {
    if (!values.out || Boolean(values.from) === Boolean(values.candidates && values['validated-by'])) throw new Error(USAGE);
    if (values.from) captureLibrary(values.from, values.out);
    else sayLibrary(validateTransfer(values.candidates!, values['validated-by']!, values.out));
  } else if (command === 'controls') {
    if (!values.run || !values.config) throw new Error(USAGE);
    console.log(JSON.stringify({ controls: await runControls(values.run, loadRunConfig(values.config)) }));
  } else {
    console.error(USAGE);
    return 2;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }, err => { console.error((err as Error).message); process.exitCode = 1; });
}
