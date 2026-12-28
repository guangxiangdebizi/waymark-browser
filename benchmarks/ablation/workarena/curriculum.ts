import { readFileSync } from 'node:fs';
import { sha256 } from '../canonical.js';

/**
 * WorkArena L1 curriculum mapping (review r6 §7.1 A1; decision 7). Question: which official seed is seed position p of
 * task type t? Invariant: the answer is a table lookup in the exported, versioned curriculum (export_l1.py, run against
 * the pinned WorkArena e885130 / BrowserGym 2706238 packages without any instance), never position-as-seed, and the
 * table is accepted only whole and consistent: 33 task types × 10 positions, orders 0..329 contiguous, positions 0..9
 * per type contiguous, occurrence counting repeats of (type, seed) in order, 15 steps, single tab, file digest equal
 * to the meta. The rep of a plan cell and any scheduling seed are separate from this mapping.
 */

export interface CurriculumRow { task_id: string; position: number; official_seed: number; order: number; occurrence: number; max_steps: number; multi_tab: boolean }
export interface CurriculumMeta {
  schema: 'wm-workarena-l1-curriculum/1';
  derivation: string;
  sources: Record<string, { url: string; commit: string; version: string }>;
  curriculum_file: string;
  curriculum_sha256: string;
  meta_seed: number; seeds_l1: number; max_steps: number;
  task_types: number; positions: number; unique_task_seed_pairs: number; unique_seed_values: number;
  task_order: string[];
  categories: Record<string, string | null>;
  python: string; numpy: string; playwright: string;
}

export const WORKARENA_COMMIT = 'e885130962f61fb64ac305497996a46cfc7d18f0';
export const BROWSERGYM_COMMIT = '2706238abbbb9793cd55193b3417aae207979128';
const ROW_KEYS = ['task_id', 'position', 'official_seed', 'order', 'occurrence', 'max_steps', 'multi_tab'];
const DEFAULT_DIR = new URL('./', import.meta.url);

export class Curriculum {
  private readonly byKey = new Map<string, CurriculumRow>();
  constructor(readonly rows: CurriculumRow[], readonly meta: CurriculumMeta, readonly sha256: string) {
    for (const row of rows) this.byKey.set(`${row.task_id}\0${row.position}`, row);
  }

  get release(): string { return `workarena@${WORKARENA_COMMIT.slice(0, 7)}+browsergym@${BROWSERGYM_COMMIT.slice(0, 7)}/l1-agent-meta42@${this.sha256.slice(0, 12)}`; }
  get taskTypes(): string[] { return [...this.meta.task_order]; }

  /** Decision 7: task + position -> official seed, order and occurrence; anything not in the table is refused. */
  seedMapping(taskId: string, position: number): { position: number; official_seed: number; order: number; occurrence: number; max_steps: number } {
    if (!this.meta.task_order.includes(taskId)) throw new Error(`${taskId} is not a task type of the L1 curriculum`);
    if (!Number.isInteger(position) || position < 0 || position >= this.meta.seeds_l1) throw new Error(`seed position ${position} of ${taskId} is outside 0..${this.meta.seeds_l1 - 1}`);
    const row = this.byKey.get(`${taskId}\0${position}`);
    if (!row) throw new Error(`no curriculum row for ${taskId} position ${position}`);
    return { position, official_seed: row.official_seed, order: row.order, occurrence: row.occurrence, max_steps: row.max_steps };
  }
}

/** Every rule of the header, on parsed rows and meta; returns the problems (empty when the table is accepted). */
export function curriculumProblems(rows: CurriculumRow[], meta: CurriculumMeta, fileSha256: string): string[] {
  const p: string[] = [];
  if (meta.schema !== 'wm-workarena-l1-curriculum/1') p.push(`schema ${meta.schema}`);
  if (fileSha256 !== meta.curriculum_sha256) p.push(`curriculum file SHA-256 ${fileSha256} is not the meta's ${meta.curriculum_sha256}`);
  if (meta.sources?.['browsergym-workarena']?.commit !== WORKARENA_COMMIT) p.push('meta: not exported from WorkArena e885130');
  for (const dist of ['browsergym-core', 'browsergym-experiments']) if (meta.sources?.[dist]?.commit !== BROWSERGYM_COMMIT) p.push(`meta: ${dist} not at BrowserGym 2706238`);
  if (meta.meta_seed !== 42 || meta.seeds_l1 !== 10 || meta.max_steps !== 15) p.push('meta: not meta_seed 42, 10 seeds, 15 steps');
  if (rows.length !== meta.positions || rows.length !== meta.task_types * meta.seeds_l1) p.push(`${rows.length} rows for ${meta.task_types} types × ${meta.seeds_l1}`);
  const types = [...new Set(rows.map(r => r.task_id))];
  if (types.length !== meta.task_types || types.join('\n') !== meta.task_order.join('\n')) p.push('task types or their order differ from the meta');
  const seen = new Map<string, number>(), positions = new Map<string, number>(), slots = new Map<string, number>();
  rows.forEach((row, i) => {
    const keys = Object.keys(row);
    if (keys.length !== ROW_KEYS.length || keys.some(k => !ROW_KEYS.includes(k))) p.push(`row ${i}: keys ${keys.join(',')}`);
    if (row.order !== i) p.push(`row ${i}: order ${row.order} (orders must be 0..${rows.length - 1} in file order)`);
    if (!Number.isSafeInteger(row.official_seed) || row.official_seed < 0 || row.official_seed >= 1000) p.push(`row ${i}: official_seed ${row.official_seed}`);
    const want = positions.get(row.task_id) ?? 0;
    const slot = `${row.task_id}\0${row.position}`;
    if (slots.has(slot)) p.push(`row ${i}: ${row.task_id} position ${row.position} appears twice (seed ${slots.get(slot)} and ${row.official_seed})`);
    else if (row.position !== want) p.push(`row ${i}: ${row.task_id} position ${row.position}, expected ${want}`);
    slots.set(slot, row.official_seed);
    positions.set(row.task_id, want + 1);
    const pair = `${row.task_id}\0${row.official_seed}`, occurrence = seen.get(pair) ?? 0;
    if (row.occurrence !== occurrence) p.push(`row ${i}: occurrence ${row.occurrence}, expected ${occurrence}`);
    seen.set(pair, occurrence + 1);
    if (row.max_steps !== meta.max_steps) p.push(`row ${i}: max_steps ${row.max_steps}`);
    if (row.multi_tab !== false) p.push(`row ${i}: multi_tab`);
  });
  for (const [task, n] of positions) if (n !== meta.seeds_l1) p.push(`${task}: ${n} positions`);
  if (seen.size !== meta.unique_task_seed_pairs) p.push(`unique (type, seed) pairs ${seen.size}, meta ${meta.unique_task_seed_pairs}`);
  if (new Set(rows.map(r => r.official_seed)).size !== meta.unique_seed_values) p.push('unique seed values differ from the meta');
  return p;
}

export function parseCurriculum(jsonl: Buffer, metaText: string): Curriculum {
  const meta = JSON.parse(metaText) as CurriculumMeta;
  const rows = jsonl.toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as CurriculumRow);
  const fileSha = sha256(jsonl);
  const problems = curriculumProblems(rows, meta, fileSha);
  if (problems.length) throw new Error(`WorkArena L1 curriculum refused: ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? ` (+${problems.length - 8})` : ''}`);
  return new Curriculum(rows, meta, fileSha);
}

/** The committed curriculum (benchmarks/ablation/workarena/l1-curriculum.v1.*). */
export function loadCurriculum(dir: URL | string = DEFAULT_DIR): Curriculum {
  const at = (name: string) => (typeof dir === 'string' ? `${dir.replace(/[\\/]$/, '')}/${name}` : new URL(name, dir));
  return parseCurriculum(readFileSync(at('l1-curriculum.v1.jsonl')), readFileSync(at('l1-curriculum.v1.meta.json'), 'utf8'));
}
