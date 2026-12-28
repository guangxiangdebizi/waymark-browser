import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { armById } from './arms.js';
import type { ArmId, CellCoords, PlanCell } from './types.js';

/**
 * Plan expansion. The full plan is written before anything runs; its order is block-randomised (one block per
 * task × seed × rep × model, arms in random order inside a block, blocks in random order) from a recorded seed.
 */

export interface PlanConfig {
  study: string;
  release: string;
  benchmark: string;
  tasks: Array<{ id: string; seeds?: number }>;
  arms: ArmId[];
  reps: number;
  models: string[];
  seed: string;
}

export interface PlanFile {
  schema: 'wm-ablation-plan/1';
  config: PlanConfig;
  count: number;
  cells_sha256: string;
}

export const KEY_FIELDS = ['study', 'release', 'benchmark', 'task_id', 'seed_position', 'rep', 'model', 'arm'] as const;

export function cellKey(c: CellCoords): string {
  return KEY_FIELDS.map(field => encodeURIComponent(String(c[field]))).join('/');
}

export function parseCellKey(key: string): CellCoords {
  const parts = key.split('/').map(decodeURIComponent);
  if (parts.length !== KEY_FIELDS.length) throw new Error(`Not a cell key: ${key}`);
  const [study, release, benchmark, task_id, seed, rep, model, arm] = parts;
  return { study, release, benchmark, task_id, seed_position: Number(seed), rep: Number(rep), model, arm: armById(arm).id };
}

/** Deterministic uniform [0, 1) stream: SHA-256(seed, label, counter), 48 bits per draw. */
export function seededRandom(seed: string, label: string): () => number {
  let counter = 0, block = Buffer.alloc(0), offset = 0;
  return () => {
    if (offset + 6 > block.length) { block = createHash('sha256').update(`${seed}\0${label}\0${counter++}`).digest(); offset = 0; }
    const value = block.readUIntBE(offset, 6);
    offset += 6;
    return value / 2 ** 48;
  };
}

export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const isName = (v: unknown) => typeof v === 'string' && v.length > 0;

/** Strict input (review r5 §5): ids are non-empty strings, counts whole numbers; "1" and 1 are not two tasks. */
export function validatePlanConfig(cfg: PlanConfig): string[] {
  const problems: string[] = [];
  for (const field of ['study', 'release', 'benchmark', 'seed'] as const) if (!isName(cfg[field])) problems.push(`${field} must be a non-empty string`);
  if (!Array.isArray(cfg.tasks) || !cfg.tasks.length) problems.push('tasks is empty');
  else {
    if (cfg.tasks.some(task => !isName(task?.id))) problems.push('every task id must be a non-empty string');
    if (new Set(cfg.tasks.map(task => String(task?.id))).size !== cfg.tasks.length) problems.push('task ids are not unique');
    if (cfg.tasks.some(task => task?.seeds !== undefined && !(Number.isInteger(task.seeds) && task.seeds >= 1))) problems.push('task seeds must be whole numbers >= 1');
    if (cfg.tasks.some(task => Object.keys(task ?? {}).some(key => key !== 'id' && key !== 'seeds'))) problems.push('a task takes id and seeds only');
  }
  if (!Array.isArray(cfg.arms) || !cfg.arms.length) problems.push('arms is empty');
  else {
    if (new Set(cfg.arms).size !== cfg.arms.length) problems.push('arms are not unique');
    for (const arm of cfg.arms) { try { if (!isName(arm)) throw new Error(`arm ${JSON.stringify(arm)} is not a name`); armById(arm); } catch (err) { problems.push((err as Error).message); } }
  }
  if (!(Number.isInteger(cfg.reps) && cfg.reps >= 1)) problems.push('reps must be a whole number >= 1');
  if (!Array.isArray(cfg.models) || !cfg.models.length || cfg.models.some(model => !isName(model)) || new Set(cfg.models).size !== cfg.models.length) problems.push('models must be a non-empty list of unique non-empty strings');
  return problems;
}

export function expandPlan(cfg: PlanConfig): PlanCell[] {
  const problems = validatePlanConfig(cfg);
  if (problems.length) throw new Error(`Invalid plan: ${problems.join('; ')}`);
  const blocks: Array<Omit<CellCoords, 'arm'>> = [];
  for (const task of cfg.tasks) {
    for (let seed = 0; seed < (task.seeds ?? 1); seed++) {
      for (let rep = 0; rep < cfg.reps; rep++) {
        for (const model of cfg.models) blocks.push({ study: cfg.study, release: cfg.release, benchmark: cfg.benchmark, task_id: task.id, seed_position: seed, rep, model });
      }
    }
  }
  const cells: PlanCell[] = [];
  for (const block of shuffled(blocks, seededRandom(cfg.seed, 'blocks'))) {
    const blockKey = [block.task_id, block.seed_position, block.rep, block.model].map(v => encodeURIComponent(String(v))).join('/');
    for (const arm of shuffled(cfg.arms, seededRandom(cfg.seed, `arms\0${blockKey}`))) {
      const coords: CellCoords = { ...block, arm };
      cells.push({ key: cellKey(coords), order: cells.length, block: blockKey, coords });
    }
  }
  if (new Set(cells.map(cell => cell.key)).size !== cells.length) throw new Error('Invalid plan: two cells expand to the same key');
  return cells;
}

function cellsText(cells: PlanCell[]): string {
  return cells.map(cell => JSON.stringify(cell)).join('\n') + '\n';
}

export function writePlan(dir: string, cfg: PlanConfig): PlanFile {
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(dir, 'plan.json'))) throw new Error(`${dir} already has a plan; a plan is written once. Use a new run directory.`);
  const cells = expandPlan(cfg);
  const text = cellsText(cells);
  const file: PlanFile = { schema: 'wm-ablation-plan/1', config: cfg, count: cells.length, cells_sha256: createHash('sha256').update(text).digest('hex') };
  writeFileSync(join(dir, 'plan.jsonl'), text);
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(file, null, 2) + '\n');
  return file;
}

export type PlanDigests = { plan_json_sha256: string; plan_jsonl_sha256: string; cells_sha256: string; count: number; config_sha256: string };

/**
 * Loads a written plan and checks it against its hash and against a fresh expansion of its own config. Review r7 §2.3:
 * the digests come from the same bytes the cells were parsed from (one read), so what is frozen is what runs.
 */
export function loadPlan(dir: string): { file: PlanFile; cells: PlanCell[]; digests: PlanDigests } {
  const json = readFileSync(join(dir, 'plan.json')), jsonl = readFileSync(join(dir, 'plan.jsonl'));
  const file = JSON.parse(json.toString('utf8')) as PlanFile;
  const text = jsonl.toString('utf8'), sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
  if (sha(text) !== file.cells_sha256) throw new Error('plan.jsonl does not match the hash in plan.json');
  if (cellsText(expandPlan(file.config)) !== text) throw new Error('plan.jsonl is not reproducible from its config and seed');
  const digests = { plan_json_sha256: sha(json), plan_jsonl_sha256: sha(jsonl), cells_sha256: file.cells_sha256, count: file.count, config_sha256: sha(JSON.stringify(file.config)) };
  return { file, cells: text.trim().split('\n').map(line => JSON.parse(line) as PlanCell), digests };
}

/** Digests of the plan files as bytes (frozen in the run record; verify-ledger compares, review r6 §2.4 changed-plan). */
export function planFileDigests(dir: string): PlanDigests {
  return loadPlan(dir).digests;
}

/** Static sharding: worker i of n owns the cells whose order ≡ i (mod n). Shards never compete for a cell. */
export function cellsForWorker(cells: PlanCell[], workers: number, worker: number): PlanCell[] {
  if (!(Number.isInteger(workers) && workers >= 1 && Number.isInteger(worker) && worker >= 0 && worker < workers)) throw new Error(`worker must be in 0..${workers - 1}`);
  return cells.filter(cell => cell.order % workers === worker);
}

/** plan − sealed, in plan order. */
export function pendingCells(cells: PlanCell[], sealed: ReadonlySet<string>): PlanCell[] {
  return cells.filter(cell => !sealed.has(cell.key));
}
