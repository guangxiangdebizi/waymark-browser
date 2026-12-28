import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, sha256 } from '../canonical.js';
import { createOnce } from '../claims.js';
import { factsSha, type FactSet } from './facts.js';
import { pairCells } from './pairing.js';
import { analysisSha, isMainContrast, isTable3Contrast, withoutTasks, type AnalysisSpec } from './spec.js';
import { contrastTables, drawsFor, expectedCells, familyRows, table2, table3, table4, type FamilyInput, type Scope } from './tables.js';

/**
 * Writes the tables of one fact set (review r6 §7.2; review r8 §2): long CSV and Markdown from the same rows, the cell
 * detail and the other fact tables (cells, attempts, requests, allocations, blocks), the gap table, the registered
 * family, the diagnostic subsets, and an index with the source root(s), the registration digest, the admission, the
 * facts digest, totals per currency and the digest of every file. Markdown is a pure function of the CSV text
 * (csvToMarkdown), so a display value cannot differ from its CSV value; recheck.ts re-renders it independently.
 * An output directory is written once (review r8 §2.2: tables for a root and a registration are made one time).
 */

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  const text = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : canonicalJson(v);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export function toCsv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return '';
  const columns = Object.keys(rows[0]);
  const want = [...columns].sort().join('\0');
  for (const row of rows) if (Object.keys(row).sort().join('\0') !== want) throw new Error('rows of one table must have the same columns');
  return [columns.join(','), ...rows.map(row => columns.map(c => cell(row[c])).join(','))].join('\n') + '\n';
}

export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); out.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) { row.push(field); out.push(row); }
  return out;
}

export function csvToMarkdown(title: string, csv: string): string {
  const [header, ...rows] = parseCsv(csv);
  if (!header) return `# ${title}\n\n(no rows)\n`;
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [`# ${title}`, '', `| ${header.map(esc).join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.map(esc).join(' | ')} |`), ''].join('\n');
}

export interface TablesIndex {
  schema: 'wm-ablation-tables/2';
  root_sha256: string; roots: string[]; analysis_sha256: string; facts_sha256: string;
  /** The admission (run and registration level): formal only when it has no reason. */
  formal: boolean; reasons: string[]; labels: string[];
  scope: Scope;
  /** Expected cells of the registration and how many of them this analysis has (confirmatory needs all). */
  coverage: { registered_cells: number; cells_in_scope: number; cells_present: number; complete: boolean };
  confirmatory: boolean;
  currencies: string[];
  totals: Record<string, { cost_total_nano: string | null; cells_planned: number; cells_started: number; cells_sealed: number; business_success: number; cells_without_amount: number }>;
  files: Array<{ path: string; bytes: number; sha256: string; rows: number }>;
}

export const TABLE_TITLES: Record<string, string> = {
  '2': 'Table 2 - success and cost per success', '2-contrasts': 'Table 2 - paired contrasts (main family)', '2-family': 'Table 2 - registered test family (Holm)',
  '2-diagnostic': 'Table 2 - diagnostic subsets (not formal: excluded blocks named)',
  '2-sensitivity': 'Table 2 - registered sensitivity analyses (not replacing the primary rows)', '2-sensitivity-contrasts': 'Table 2 - main contrasts of the sensitivity analyses (outside the test family)',
  '3': 'Table 3 - workload and mechanisms', '3-contrasts': 'Table 3 - mechanism contrasts, single openings and the 2x2 interaction', '3-diagnostic': 'Table 3 - diagnostic subsets (not formal: excluded blocks named)',
  '4': 'Table 4 - shared-source accounting, nested prefixes', '4-actual': 'Table 4 - actual ledger (sources paid once)', '4-crossover': 'Table 4 - first observed crossover',
  gaps: 'Gaps - missing, drifted, undecided, duplicated cells'
};

/** Refuses an output directory that already has anything in it (tables are made once per root and registration). */
export function claimOutDir(outDir: string): void {
  if (existsSync(outDir) && readdirSync(outDir).length) throw new Error(`${outDir} is not empty: tables for a root and a registration are written once; use a new directory`);
  mkdirSync(outDir, { recursive: true });
}

export function renderTables(facts: FactSet, spec: AnalysisSpec, outDir: string, families: FamilyInput[] = [], options: { scope?: Scope; claimed?: boolean } = {}): TablesIndex {
  if (!options.claimed) claimOutDir(outDir);
  if (facts.analysis_sha256 !== analysisSha(spec)) throw new Error('the facts were built under another registration');
  const scope = options.scope ?? 'batch';
  const draws = drawsFor(facts, spec, scope);
  const main = spec.contrasts.filter(isMainContrast).map(c => c.id);
  const mechanism = spec.contrasts.filter(isTable3Contrast).map(c => c.id);
  const t4 = table4(families);
  const t2c = contrastTables(facts, spec, { table: '2', contrasts: main, metrics: ['business_success'], costs: true, scope, draws });
  const t3c = contrastTables(facts, spec, { table: '3', contrasts: mechanism, metrics: ['requests', 'turns', 'tool_calls', 'atomic_dispatched', 'wall_ms', 'business_success'], costs: false, scope, draws });
  const registered = expectedCells(facts, spec, 'registration'), inScope = expectedCells(facts, spec, scope), present = new Set(facts.cells.map(c => c.key));
  const coverage = { registered_cells: registered.length, cells_in_scope: inScope.length, cells_present: inScope.filter(e => present.has(e.key)).length, complete: registered.every(e => present.has(e.key)) };
  const family = familyRows(t2c.rows, spec, { complete: coverage.complete && facts.formal, why: coverage.complete ? null : `${coverage.cells_present} of ${coverage.registered_cells} registered cells in this analysis (first or partial batch)` });
  const expectedKeys = [...new Set(inScope.map(e => e.pair_key))];
  const blocks = pairCells(facts, spec.expected.arms, { expected: expectedKeys, clusterOf: t => spec.clusters?.[t] });
  const rows = (x: unknown) => x as Array<Record<string, unknown>>;
  // Registered sensitivity analyses (review r8 §3.2): the same rows without the excluded tasks, labelled, outside the
  // family, with their own draw table over the remaining clusters.
  const sensitivity2: Array<Record<string, unknown>> = [], sensitivityC: Array<Record<string, unknown>> = [];
  for (const sa of spec.sensitivity ?? []) {
    const reduced = withoutTasks(spec, sa.exclude_tasks), kept = { ...facts, cells: facts.cells.filter(c => !sa.exclude_tasks.includes(c.task_id)) };
    const sdraws = drawsFor(kept, reduced, scope);
    for (const r of table2(kept, reduced, scope)) sensitivity2.push({ sensitivity: sa.id, excluded: sa.exclude_tasks.join(' '), reason: sa.reason, ...r });
    for (const r of contrastTables(kept, reduced, { table: '2', contrasts: main, metrics: ['business_success'], costs: true, scope, draws: sdraws, family: false }).rows) sensitivityC.push({ sensitivity: sa.id, excluded: sa.exclude_tasks.join(' '), reason: sa.reason, ...r });
  }
  const tables: Record<string, Array<Record<string, unknown>>> = {
    '2': rows(table2(facts, spec, scope)), '2-contrasts': rows(t2c.rows), '2-family': rows(family), '2-diagnostic': rows(t2c.diagnostic),
    '2-sensitivity': sensitivity2, '2-sensitivity-contrasts': sensitivityC,
    '3': rows(table3(facts, spec)), '3-contrasts': rows(t3c.rows), '3-diagnostic': rows(t3c.diagnostic),
    '4': rows(t4.rows), '4-actual': t4.actual, '4-crossover': t4.crossover,
    gaps: rows(blocks.gaps)
  };
  const files: TablesIndex['files'] = [];
  const put = (name: string, text: string, n: number) => { writeFileSync(join(outDir, name), text); files.push({ path: name, bytes: Buffer.byteLength(text), sha256: sha256(text), rows: n }); };
  const jsonl = (name: string, items: unknown[]) => put(name, items.map(x => canonicalJson(x)).join('\n') + (items.length ? '\n' : ''), items.length);
  jsonl('cells.jsonl', facts.cells);
  // Review r8 §2.1 item 4: the attempt, request and allocation facts and the blocks are persisted, not only the cells.
  jsonl('attempts.jsonl', facts.attempts);
  jsonl('requests.jsonl', facts.requests);
  jsonl('allocations.jsonl', facts.allocations);
  jsonl('blocks.jsonl', blocks.blocks.map(b => ({ pair_key: b.pair_key, task_id: b.task_id, model: b.model, cluster: b.cluster, stratum: b.stratum, complete: b.complete, comparable: b.comparable, gaps: b.gaps, cells: Object.fromEntries(Object.entries(b.cells).map(([arm, c]) => [arm, c.key])) })));
  for (const [name, list] of Object.entries(tables)) {
    const csv = toCsv(list);
    put(`${name}.csv`, csv, list.length);
    put(`${name}.md`, csvToMarkdown(TABLE_TITLES[name], csv), list.length);
  }
  const totals: TablesIndex['totals'] = {};
  for (const currency of spec.currencies) {
    const without = facts.cells.filter(c => c.cost_currencies.some(x => x !== currency)).length;
    totals[currency] = {
      cost_total_nano: without ? null : facts.cells.reduce((s, c) => s + BigInt(c.cost[currency] ?? '0'), 0n).toString(),
      cells_planned: facts.cells.length, cells_started: facts.cells.filter(c => c.started).length, cells_sealed: facts.cells.filter(c => c.sealed).length,
      business_success: facts.cells.filter(c => c.sealed && c.business === 'success').length, cells_without_amount: without
    };
  }
  const confirmatory = family.length > 0 && family.every(f => f.confirmatory);
  const labels = [...(facts.synthetic ? ['SYNTHETIC USAGE: scripted provider and test prices; not provider tokens, not money.'] : []), ...(!facts.formal ? ['DIAGNOSTIC ONLY: no formal unit cost, test or saving rate.'] : []),
    ...(!confirmatory ? [`NO CONFIRMATORY CONCLUSION: ${family[0]?.note ?? 'no registered family'}`] : []), ...(families.length ? ['Table 4 input is family events as given (L3 induction is #147).'] : [])];
  const index: TablesIndex = { schema: 'wm-ablation-tables/2', root_sha256: facts.root_sha256, roots: facts.roots, analysis_sha256: facts.analysis_sha256, facts_sha256: factsSha(facts), formal: facts.formal, reasons: facts.reasons, labels, scope, coverage, confirmatory, currencies: spec.currencies, totals, files };
  createOnce(join(outDir, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  return index;
}
