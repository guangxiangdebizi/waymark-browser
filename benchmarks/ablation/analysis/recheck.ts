import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalSha256, sha256 } from '../canonical.js';
import { effectsFromFiles, sendProofs } from '../authority.js';
import { loadPublished, rootOf, snapshotFiles } from '../dataset.js';
import { recount } from '../recount.js';
import { analysisSha, clusterSourceProblems, validateSpec, type AnalysisSpec } from './spec.js';

/**
 * Independent re-check of published tables (review r6 §7.3 S5; review r8 §2.2). Question: do the tables say what the
 * sealed rows and the registration say? Invariant: no shared formula with the pipeline that made the tables: it
 * imports nothing from costs.ts, summarize.ts, analysis/admission.ts, facts.ts, pairing.ts, tables.ts, render.ts or
 * stats.ts; from spec.ts only the registration's digest and its self-consistency check (no data is involved there).
 * It reads the published snapshot (every file re-hashed against its index) and the registration given by the caller
 * (whose digest must be the index's and, when given, the registry's), and recovers from them, not from the tables:
 * - the admission: event states from recount.ts, integrity / infrastructure and washed-out verdicts, unconfirmed
 *   cleanups, mixed sources, and the run against the registration (protocol, price basis, currencies, routes,
 *   planned cells inside the registered blocks × arms); the index's `formal` must equal it (review r8 §2.2 row 3);
 * - the expected rows: table 2 has exactly one row per registered (benchmark, site combination [, overall], model, arm)
 *   × reporting currency of the scope, every count and amount recomputed (an amount in another currency is missing,
 *   never 0);
 * - the main contrasts: per-block cost differences from the recount, their mean, the exact permutation p (own
 *   enumeration or binomial) and Holm over the registered family with placeholders; inference fields of a row that is
 *   not formal must be empty;
 * - file digests, and that each Markdown file is exactly the rendering of its CSV.
 *
 *   npx tsx benchmarks/ablation/analysis/recheck.ts <published snapshot dir> <tables dir> <registration file> <registration sha256>
 */

type Obj = Record<string, unknown>;
const rows = (b: Buffer | undefined): Obj[] => (b?.toString('utf8') ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l) as Obj);

function csv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { f += '"'; i++; } else if (ch === '"') q = false; else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(f); f = ''; }
    else if (ch === '\n') { row.push(f); out.push(row); row = []; f = ''; }
    else if (ch !== '\r') f += ch;
  }
  if (f || row.length) { row.push(f); out.push(row); }
  return out;
}
/** CSV rows as objects by header name. */
const table = (text: string | undefined): Array<Record<string, string>> => { const [h, ...b] = csv(text ?? ''); return h ? b.map(r => Object.fromEntries(h.map((name, i) => [name, r[i] ?? '']))) : []; };

function markdown(title: string, text: string): string {
  const [header, ...body] = csv(text);
  if (!header) return `# ${title}\n\n(no rows)\n`;
  const e = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [`# ${title}`, '', `| ${header.map(e).join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...body.map(r => `| ${r.map(e).join(' | ')} |`), ''].join('\n');
}

function wilson95(k: number, n: number): [number, number] | null {
  if (!n) return null;
  const z = 1.959963984540054, p = k / n, d = 1 + (z * z) / n, c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

/** Two-sided exact sign-flip p as a double (own code): binomial when every non-zero |d| is equal, else enumeration (≤ 16). */
function exactP(d: bigint[]): number | 'not-exact' {
  const abs = (x: bigint) => (x < 0n ? -x : x), nz = d.filter(x => x !== 0n), obs = abs(d.reduce((a, b) => a + b, 0n));
  if (!nz.length) return 1;
  if (nz.every(x => abs(x) === abs(nz[0]))) {
    const m = nz.length, t = obs / abs(nz[0]);
    let hits = 0n, c = 1n;
    for (let k = 0; k <= m; k++) { if (abs(BigInt(2 * k - m)) >= t) hits += c; c = (c * BigInt(m - k)) / BigInt(k + 1); }
    // hits / 2^m without losing a small probability: exponent arithmetic on the top bits.
    const bits = hits.toString(2).length, shift = Math.max(0, bits - 60), e = shift - m;
    return Math.min(1, Number(hits >> BigInt(shift)) * 2 ** Math.trunc(e / 2) * 2 ** (e - Math.trunc(e / 2)));
  }
  if (nz.length > 16) return 'not-exact';
  let hits = 0;
  for (let mask = 0; mask < 2 ** nz.length; mask++) { let s = 0n; nz.forEach((x, i) => { s += mask & (1 << i) ? -x : x; }); if (abs(s) >= obs) hits++; }
  return hits / 2 ** nz.length;
}

/** Holm step-down adjusted p (own code); null p counts as 1 and stays empty. */
function holmAdjusted(ps: Array<number | null>): Array<number | null> {
  const m = ps.length, order = ps.map((p, i) => ({ q: p ?? 1, i })).sort((a, b) => a.q - b.q || a.i - b.i), out = new Array<number | null>(m).fill(null);
  let running = 0;
  order.forEach((h, rank) => { running = Math.max(running, Math.min(1, (m - rank) * h.q)); if (ps[h.i] !== null) out[h.i] = running; });
  return out;
}

const TITLES: Record<string, string> = {
  '2': 'Table 2 - success and cost per success', '2-contrasts': 'Table 2 - paired contrasts (main family)', '2-family': 'Table 2 - registered test family (Holm)',
  '2-diagnostic': 'Table 2 - diagnostic subsets (not formal: excluded blocks named)',
  '2-sensitivity': 'Table 2 - registered sensitivity analyses (not replacing the primary rows)', '2-sensitivity-contrasts': 'Table 2 - main contrasts of the sensitivity analyses (outside the test family)',
  '3': 'Table 3 - workload and mechanisms', '3-contrasts': 'Table 3 - mechanism contrasts, single openings and the 2x2 interaction', '3-diagnostic': 'Table 3 - diagnostic subsets (not formal: excluded blocks named)',
  '4': 'Table 4 - shared-source accounting, nested prefixes', '4-actual': 'Table 4 - actual ledger (sources paid once)', '4-crossover': 'Table 4 - first observed crossover',
  gaps: 'Gaps - missing, drifted, undecided, duplicated cells'
};
const MAIN: ReadonlyArray<[string, string]> = [['L0', 'R'], ['L1', 'L0'], ['D', 'L1'], ['L2', 'D'], ['L3', 'L2']];
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const enc = (v: unknown) => encodeURIComponent(String(v));

export function recheckTables(snapshotDir: string, tablesDir: string, spec: AnalysisSpec, registrationSha?: string): { ok: boolean; problems: string[]; checked: Record<string, number>; admission: string[] } {
  const problems: string[] = [], checked: Record<string, number> = { files: 0, cells: 0, table2_rows: 0, markdown: 0, contrasts: 0, family: 0 };
  const index = JSON.parse(readFileSync(join(tablesDir, 'index.json'), 'utf8')) as { root_sha256: string; analysis_sha256: string; formal: boolean; scope: 'batch' | 'registration'; totals: Record<string, { cost_total_nano: string | null; cells_planned: number; cells_sealed: number }>; files: Array<{ path: string; bytes: number; sha256: string; rows: number }> };
  const regSha = analysisSha(spec);
  if (index.analysis_sha256 !== regSha) problems.push(`the tables were made under registration ${index.analysis_sha256?.slice(0, 12)}, this one is ${regSha.slice(0, 12)}`);
  if (registrationSha !== undefined && registrationSha !== regSha) problems.push(`the registration has digest ${regSha.slice(0, 12)}, the registry says ${registrationSha.slice(0, 12)}`);
  const text = new Map<string, string>();
  for (const f of index.files) {
    const path = join(tablesDir, f.path);
    if (!existsSync(path)) { problems.push(`${f.path}: missing`); continue; }
    const bytes = readFileSync(path);
    if (bytes.length !== f.bytes || sha256(bytes) !== f.sha256) problems.push(`${f.path}: bytes differ from the index`);
    text.set(f.path, bytes.toString('utf8'));
    checked.files++;
  }
  for (const [name, title] of Object.entries(TITLES)) {
    const c = text.get(`${name}.csv`), m = text.get(`${name}.md`);
    if (c === undefined || m === undefined) { problems.push(`${name}: csv or md missing`); continue; }
    if (markdown(title, c) !== m) problems.push(`${name}.md is not the rendering of ${name}.csv`);
    checked.markdown++;
  }
  const snap = loadPublished(snapshotDir, index.root_sha256);
  if (rootOf(snapshotFiles(snap)) !== index.root_sha256) problems.push('the snapshot is not the one the tables name (root differs)');
  const planCells = rows(snap.files.get('plan.jsonl')) as Array<{ key: string; coords: Obj }>;
  const plan = planCells.map(r => r.key);
  const shardNames = [...new Set([...snap.files.keys()].filter(p => p.startsWith('shards/')).map(p => p.split('/')[1]))].sort();
  const attempts = shardNames.flatMap(s => rows(snap.files.get(`shards/${s}/attempts.jsonl`)));
  const requestRows = shardNames.flatMap(s => rows(snap.files.get(`shards/${s}/requests.jsonl`)));
  const verdicts = shardNames.flatMap(s => rows(snap.files.get(`shards/${s}/verdicts.jsonl`)));
  const priceBytes = snap.files.get('frozen/prices.json');
  const prices = JSON.parse(priceBytes?.toString('utf8') ?? 'null') as { models?: Record<string, { currency?: string }> } | null;
  const costs = recount(shardNames.map(s => ({ shard: s, rows: rows(snap.files.get(`shards/${s}/requests.jsonl`)), proofs: sendProofs(effectsFromFiles(snap.files, `shards/${s}/authority/`)) })), prices);
  const started = new Set(attempts.filter(r => r.type === 'attempt_started').map(r => String(r.cell)));
  const sealed = new Map<string, Obj>();
  for (const r of attempts) if (r.type === 'cell_sealed' && !sealed.has(String(r.cell))) sealed.set(String(r.cell), r);
  /** A cell's amount in one currency: missing (null) when its priced events carry another currency. */
  const amount = (cell: string, currency: string): bigint | null => { const m = costs.cells.get(cell); if (m && [...m.keys()].some(c => c !== currency)) return null; return m?.get(currency) ?? 0n; };

  // Admission, recovered from the rows and the registration.
  const reasons: string[] = [...validateSpec(spec), ...clusterSourceProblems(spec)].map(p => `registration: ${p}`);
  const gapEvents = [...costs.events.values()].filter(e => e.state !== 'priced' && e.state !== 'not_sent');
  if (gapEvents.length) reasons.push(`${gapEvents.length} billing event(s) without a known cost (${[...new Set(gapEvents.map(e => e.state))].join(', ')})`);
  const verdictOf = new Map(verdicts.map(v => [String(v.verdict_id), v]));
  if ([...sealed.values()].some(s => { const v = verdictOf.get(String(s.verdict_id)); return v?.integrity === true || v?.infrastructure === true; })) reasons.push('a cell sealed on an integrity or infrastructure verdict');
  const sealedOn = new Set(attempts.filter(r => r.type === 'cell_sealed').map(r => String(r.verdict_id)));
  if (verdicts.some(v => v.integrity === true && !sealedOn.has(String(v.verdict_id)))) reasons.push('an integrity verdict on an attempt its cell was not sealed on');
  if (attempts.some(r => r.type === 'attempt_ended' && (r.cleanup as Obj | undefined)?.clean === false)) reasons.push('a cleanup that could not be confirmed');
  if (new Set(requestRows.filter(r => r.phase === 'sent').map(r => Boolean(r.synthetic))).size > 1) reasons.push('synthetic and real requests in one run');
  if (plan.some(k => !sealed.has(k))) reasons.push('a plan cell is not sealed');
  const run = JSON.parse(snap.files.get('frozen/run.json')?.toString('utf8') ?? 'null') as { protocol: { id: string; sha256: string }; invariant: { price_table?: { version?: string; sha256?: string }; models?: Array<{ model: string; provider: string; options?: Obj }>; library?: { validity?: string; learned_on?: string[] } | null } } | null;
  if (!run) reasons.push('no run record');
  else {
    if (run.protocol.id !== spec.protocol?.id || run.protocol.sha256 !== spec.protocol?.sha256) reasons.push('protocol differs from the registration');
    if (run.invariant.price_table?.version !== spec.price_basis?.table_version || run.invariant.price_table?.sha256 !== spec.price_basis?.table_sha256 || (priceBytes && sha256(priceBytes) !== spec.price_basis?.table_sha256)) reasons.push('price basis differs from the registration');
    const models = [...new Set(planCells.map(c => String(c.coords.model)))];
    const tableCurrencies = new Set(models.map(m => prices?.models?.[m]?.currency ?? '?'));
    if (tableCurrencies.size !== new Set(spec.currencies).size || [...tableCurrencies].some(c => !spec.currencies.includes(c))) reasons.push(`currency: table ${[...tableCurrencies].join(',')}, registration ${spec.currencies.join(',')}`);
    for (const m of models) {
      const e = run.invariant.models?.find(x => x.model === m);
      const route = e ? [e.provider, e.options?.provider_model, e.options?.mapping].filter(x => typeof x === 'string' && x.length).join(':') : null;
      if (route !== spec.model_routes?.[m]) reasons.push(`route of ${m}: run ${route}, registration ${spec.model_routes?.[m]}`);
    }
  }
  // The registered blocks × arms, by own loops.
  const e = spec.expected, regBlocks: Obj[] = [];
  for (const t of e?.tasks ?? []) for (let s = 0; s < (t.seeds ?? 1); s++) for (let rep = 0; rep < e.reps; rep++) for (const model of e.models) regBlocks.push({ study: e.study, release: e.release, benchmark: e.benchmark, task_id: t.id, seed_position: s, rep, model });
  const blockKey = (b: Obj) => ['study', 'release', 'benchmark', 'task_id', 'seed_position', 'rep', 'model'].map(f => enc(b[f])).join('/');
  const registered = new Set(regBlocks.flatMap(b => (e?.arms ?? []).map(arm => `${blockKey(b)}/${enc(arm)}`)));
  if (plan.some(k => !registered.has(k))) reasons.push('a planned cell is outside the registered blocks × arms');
  if (Boolean(index.formal) !== (reasons.length === 0)) problems.push(`the index says formal=${index.formal}, the rows and the registration say ${reasons.length === 0}${reasons.length ? ` (${reasons.slice(0, 3).join('; ')})` : ''}`);

  // Cells.
  const detail = (text.get('cells.jsonl') ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l) as Obj);
  if (canonicalSha256(detail.map(d => d.key).sort()) !== canonicalSha256([...plan].sort())) problems.push('cells.jsonl does not have exactly one row per plan cell');
  for (const d of detail) {
    const key = String(d.key), s = sealed.get(key);
    if (Boolean(d.started) !== started.has(key)) problems.push(`${key}: started ${d.started}, rows say ${started.has(key)}`);
    if (Boolean(d.sealed) !== Boolean(s)) problems.push(`${key}: sealed ${d.sealed}, rows say ${Boolean(s)}`);
    if (s && (d.business !== s.business || d.strict !== s.success)) problems.push(`${key}: outcome differs from its seal row`);
    for (const [currency, got] of Object.entries((d.cost as Obj) ?? {})) if (BigInt(String(got)) !== (costs.cells.get(key)?.get(currency) ?? 0n)) problems.push(`${key}: ${currency} cost ${got} but the independent recount gives ${costs.cells.get(key)?.get(currency) ?? 0n}`);
    for (const [currency, want] of costs.cells.get(key) ?? []) if (BigInt(String((d.cost as Obj)?.[currency] ?? '0')) !== want) problems.push(`${key}: ${currency} cost missing from the cell detail`);
    checked.cells++;
  }
  for (const currency of spec.currencies ?? []) {
    const amounts = plan.map(k => amount(k, currency));
    const want = amounts.some(a => a === null) ? null : amounts.reduce<bigint>((s, a) => s + (a as bigint), 0n).toString();
    if ((index.totals[currency]?.cost_total_nano ?? null) !== want) problems.push(`total ${currency}: index ${index.totals[currency]?.cost_total_nano}, recount ${want}`);
    if (index.totals[currency]?.cells_planned !== plan.length || index.totals[currency]?.cells_sealed !== sealed.size) problems.push(`counts ${currency}: index differs from the rows`);
  }

  // A replay arm counts only with a library that transfers and was not learned here (issue #147), by own rules.
  const library = run?.invariant.library, learned = library?.learned_on ?? [];
  const replayUnproven = (cell: { arm: string; benchmark: string; task: string }) => cell.arm === 'L3' && (!library || !['held-out-transfer', 'no-scripts'].includes(String(library.validity)) || learned.some(t => t === `${cell.benchmark}/${cell.task}` || (cell.benchmark !== 'fixture' && t.startsWith(`${cell.benchmark}/`))));
  const unproven = new Set(planCells.filter(c => replayUnproven({ arm: String(c.coords.arm), benchmark: String(c.coords.benchmark), task: String(c.coords.task_id) })).map(c => c.key));

  // Table 2: the expected row set, then every row.
  const strataOf = (task: string) => spec.clusters?.[task]?.stratum ?? 'unclustered';
  const scopeBlocks = index.scope === 'registration' ? regBlocks : [...new Map(planCells.map(c => [blockKey(c.coords), c.coords])).values()];
  const scopeCells = scopeBlocks.flatMap(b => (e?.arms ?? []).map(arm => ({ key: `${blockKey(b)}/${enc(arm)}`, benchmark: String(b.benchmark), stratum: strataOf(String(b.task_id)), model: String(b.model), arm: String(arm) })));
  const allStrata = new Set(Object.values(spec.clusters ?? {}).map(c => c.stratum));
  const groups = new Map<string, string[]>();
  for (const c of scopeCells) for (const sites of allStrata.size > 1 ? [c.stratum, '*'] : [c.stratum]) { const k = [c.benchmark, sites, c.model, c.arm].join('|'); groups.set(k, [...(groups.get(k) ?? []), c.key]); }
  const t2 = table(text.get('2.csv'));
  const wantKeys = [...groups.keys()].flatMap(k => (spec.currencies ?? []).map(cur => `${k}|${cur}`)).sort(), gotKeys = t2.map(r => [r.benchmark, r.sites, r.model, r.arm, r.currency].join('|')).sort();
  if (canonicalSha256(wantKeys) !== canonicalSha256(gotKeys)) problems.push(`table 2 rows are not the registered set: expected ${wantKeys.length} (${wantKeys.filter(k => !gotKeys.includes(k)).slice(0, 2).join(', ') || 'none missing'}), got ${gotKeys.length} (${gotKeys.filter(k => !wantKeys.includes(k)).slice(0, 2).join(', ') || 'none extra'})`);
  const planned = new Set(plan);
  for (const r of t2) {
    const members = (groups.get([r.benchmark, r.sites, r.model, r.arm].join('|')) ?? []).filter(k => planned.has(k));
    const where = `table 2 ${r.model}/${r.arm}/${r.sites}/${r.currency}`;
    if (canonicalSha256([...members].sort()) !== r.source_cells_sha256 || String(members.length) !== r.source_cells) problems.push(`${where}: source index does not match its cells`);
    const sB = members.filter(k => sealed.get(k)?.business === 'success').length, st = members.filter(k => started.has(k));
    const amounts = st.map(k => amount(k, r.currency)), missing = amounts.filter(a => a === null).length;
    const total = amounts.reduce<bigint>((s, a) => s + (a ?? 0n), 0n);
    const want: Record<string, string> = {
      n_expected: String((groups.get([r.benchmark, r.sites, r.model, r.arm].join('|')) ?? []).length), n_planned: String(members.length), n_started: String(st.length), n_sealed: String(members.filter(k => sealed.has(k)).length),
      s_business: String(sB), s_strict: String(members.filter(k => sealed.get(k)?.success === true).length), cost_missing_cells: String(missing),
      cost_total_nano: missing ? '' : total.toString()
    };
    for (const [name, value] of Object.entries(want)) if (r[name] !== value) problems.push(`${where}: ${name} ${r[name]}, rows say ${value}`);
    if (r.cost_per_business_success) {
      const unit = (2n * total + BigInt(sB)) / (2n * BigInt(sB));
      const fmt = `${unit / 1_000_000_000n}.${(unit % 1_000_000_000n).toString().padStart(9, '0')}`;
      const none = missing || !index.formal || members.some(k => unproven.has(k));
      if (none || r.cost_per_business_success !== fmt) problems.push(`${where}: unit cost ${r.cost_per_business_success}, rows say ${none ? 'none' : fmt}`);
    }
    const w = wilson95(sB, st.length), got = r.business_wilson95;
    if ((w === null) !== (got === '') || (w && got && JSON.parse(got).some((x: number, i: number) => Math.abs(x - w[i]) > 1e-12))) problems.push(`${where}: Wilson interval differs`);
    checked.table2_rows++;
  }

  // Main contrasts: per-block cost differences, mean, exact p; inference empty where not formal.
  const contrasts = table(text.get('2-contrasts.csv'));
  const pByMember = new Map<string, number | null>();
  for (const r of contrasts) {
    const inference = ['estimate', 'interval', 'p', 'p_holm', 'saving_rate'];
    if (r.formal !== 'true') { for (const f of inference) if (r[f]) problems.push(`2-contrasts ${r.contrast}/${r.model}/${r.metric}: not formal but ${f} is ${r[f]}`); continue; }
    if (r.metric !== 'cost_per_block_diff_nano') continue;
    const c = spec.contrasts.find(x => x.id === r.contrast);
    if (!c || c.kind !== 'pair') { problems.push(`2-contrasts ${r.contrast}: not a registered pair`); continue; }
    const blocks = scopeBlocks.filter(b => String(b.model) === r.model).map(b => blockKey(b));
    const d = blocks.map(b => { const t = amount(`${b}/${enc(c.treatment)}`, r.currency), k = amount(`${b}/${enc(c.control)}`, r.currency); return t === null || k === null ? null : t - k; });
    if (d.some(x => x === null) || blocks.some(b => !sealed.has(`${b}/${enc(c.treatment)}`) || !sealed.has(`${b}/${enc(c.control)}`))) { problems.push(`2-contrasts ${r.contrast}/${r.model}: formal, but a block of the scope is not complete in the rows`); continue; }
    if (blocks.some(b => unproven.has(`${b}/${enc(c.treatment)}`) || unproven.has(`${b}/${enc(c.control)}`))) { problems.push(`2-contrasts ${r.contrast}/${r.model}: formal, but its replay arm stands on a library not shown to transfer`); continue; }
    const diffs = d as bigint[], mean = Number(diffs.reduce((a, b) => a + b, 0n)) / diffs.length;
    if (!close(Number(r.estimate), mean)) problems.push(`2-contrasts ${r.contrast}/${r.model}: mean difference ${r.estimate}, rows say ${mean}`);
    const p = exactP(diffs);
    if (p !== 'not-exact' && !close(Number(r.p), p)) problems.push(`2-contrasts ${r.contrast}/${r.model}: p ${r.p}, own exact test says ${p}`);
    if (p === 'not-exact' && r.p_method !== 'monte-carlo+1') problems.push(`2-contrasts ${r.contrast}/${r.model}: method ${r.p_method}, more than 16 distinct non-zero differences need Monte Carlo`);
    if (r.currency === spec.family?.currency) pByMember.set(`${r.contrast}\0${r.model}`, Number(r.p));
    checked.contrasts++;
  }
  // Sensitivity analyses: exactly the registered ones, never in the family.
  const sens = table(text.get('2-sensitivity-contrasts.csv')), sensIds = new Set(table(text.get('2-sensitivity.csv')).map(r => r.sensitivity));
  const wantIds = new Set((spec.sensitivity ?? []).map(x => x.id));
  if ([...sensIds].some(id => !wantIds.has(id))) problems.push(`sensitivity tables name ${[...sensIds].join(', ') || 'none'}, the registration ${[...wantIds].join(', ') || 'none'}`);
  for (const r of sens) if (r.p_holm || r.holm_family === 'true') problems.push(`sensitivity ${r.sensitivity} ${r.contrast}/${r.model}: in the test family`);
  // The registered family, left-joined, Holm recomputed.
  const fam = table(text.get('2-family.csv')), members = spec.family?.members ?? [];
  if (fam.length !== members.length || members.some((m, i) => fam[i]?.contrast !== m.contrast || fam[i]?.model !== m.model)) problems.push(`2-family has ${fam.length} row(s), the registration ${members.length} member(s) in another order or set`);
  else {
    const adjusted = holmAdjusted(members.map(m => pByMember.get(`${m.contrast}\0${m.model}`) ?? null));
    members.forEach((m, i) => {
      const r = fam[i], want = adjusted[i];
      if ((r.p_holm === '') !== (want === null) || (want !== null && !close(Number(r.p_holm), want))) problems.push(`2-family ${m.contrast}/${m.model}: p_holm ${r.p_holm}, own Holm gives ${want}`);
      if (r.family_size !== String(members.length)) problems.push(`2-family ${m.contrast}/${m.model}: family size ${r.family_size}, registered ${members.length}`);
      checked.family++;
    });
    if (spec.family?.kind === 'webarena-main' && members.length !== (e?.models.length ?? 0) * MAIN.length) problems.push('the registered main family is not models × the five main pairs');
  }
  return { ok: problems.length === 0, problems, checked, admission: reasons };
}

if (process.argv[1] && /recheck\.ts$/.test(process.argv[1])) {
  const [snapshotDir, tablesDir, registration, sha] = process.argv.slice(2);
  if (!snapshotDir || !tablesDir || !registration || !sha) { console.error('usage: recheck.ts <published snapshot dir> <tables dir> <registration file> <registration sha256>'); process.exitCode = 2; }
  else {
    const result = recheckTables(snapshotDir, tablesDir, JSON.parse(readFileSync(registration, 'utf8')) as AnalysisSpec, sha);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  }
}
