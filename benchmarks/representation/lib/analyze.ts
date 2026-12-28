/**
 * Analysis of a captured run directory: token counts, ground-truth checks, tables and the generated report.
 * Reads only files under <dir>/raw and <dir>/run.json, so a committed run can be re-analysed without a browser.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { CLEANED, UNCLEANED, serializeFrames, type AXNode } from './axSerialize.js';
import { countAll, TOKENIZERS } from './tokens.js';
import { checkRepresentation, l0AriaRole, type Entry, type GroundTruth, type TruthResult } from './truth.js';
import { compare, num, pageMeans, pct, pooledPerLoad, reversals, toCsv, toMarkdown, type Comparison, type Count } from './tables.js';

export const REPRESENTATIONS = ['html_initial', 'dom_rendered', 'ax_full_cleaned', 'l0_snapshot', 'l0_plus_reads', 'py_cleaned_tree_historical'] as const;
export const BASELINES = ['html_initial', 'ax_full_cleaned'] as const;
export const DIAGNOSTICS = ['l0_text_field', 'l0_without_refs_map', 'ax_full_uncleaned', 'py_snapshot_historical', 'html_initial_lf'] as const;
const HANDLES = new Set(['ax_full_cleaned', 'l0_snapshot', 'l0_plus_reads']);

interface Rep { parts: string[]; entries?: Entry[]; missing?: string }
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const codePoints = (text: string) => [...text].length;
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

function payloadOf(text: string): any {
  try { return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT'))); } catch { return undefined; }
}

/**
 * Counterfactual, not a released output: the same tool result with the `refs` object emptied, so that
 * l0_snapshot - l0_without_refs_map is what the refs map costs. Only produced when re-serialising the parsed
 * payload reproduces the received text exactly.
 */
function withoutRefs(text: string, payload: any): Rep {
  const head = text.slice(0, text.indexOf('\n') + 1), tail = text.slice(text.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT'));
  if (head + JSON.stringify(payload, null, 2) + tail !== text) return { parts: [], missing: 'payload does not re-serialise to the received text' };
  return { parts: [head + JSON.stringify({ ...payload, refs: {} }, null, 2) + tail] };
}

interface LoadData { reps: Record<string, Rep>; diag: Record<string, Rep>; capture?: any; l0Payload?: any; readPayloads: any[]; axReserialized?: boolean }

function assemble(dir: string, truth: GroundTruth, load: number, fixture: Buffer): LoadData {
  const loadDir = join(dir, 'raw', truth.page, `load${load}`);
  const reps: Record<string, Rep> = {}, diag: Record<string, Rep> = {};
  const missingAll = (reason: string) => {
    for (const r of REPRESENTATIONS) reps[r] = { parts: [], missing: reason };
    for (const r of DIAGNOSTICS) diag[r] = { parts: [], missing: reason };
  };
  const hist = join(dir, 'raw', 'historical', `${truth.fixture}.cleaned_a11y_tree.txt`);
  const histSnap = join(dir, 'raw', 'historical', `${truth.fixture}.waymark_snapshot.txt`);
  const histMeta = existsSync(join(dir, 'raw', 'historical', 'meta.json')) ? readJson(join(dir, 'raw', 'historical', 'meta.json')) : { reason: 'historical step not run' };
  const fileOr = (path: string, reason: string): Rep => existsSync(path) ? { parts: [readFileSync(path, 'utf8')] } : { parts: [], missing: reason };
  if (!existsSync(join(loadDir, 'capture.json'))) {
    missingAll('load not captured');
  } else {
    const cap = readJson(join(loadDir, 'capture.json'));
    const err = (key: string) => cap.errors?.[key] ? `${key}: ${cap.errors[key]}` : `${key} not captured`;
    const fixtureSha = createHash('sha256').update(fixture).digest('hex');
    const served = (cap.served ?? []) as Array<{ sha256?: string; status: number }>;
    reps.html_initial = served.length && served.every(s => s.status === 200 && s.sha256 === fixtureSha)
      ? { parts: [fixture.toString('utf8')] } : { parts: [], missing: served.length ? 'served bytes differ from the fixture' : 'fixture was not served in this load' };
    reps.dom_rendered = fileOr(join(loadDir, 'dom_rendered.html'), err('dom_rendered'));
    let axReserialized: boolean | undefined;
    if (!existsSync(join(loadDir, 'ax_nodes.json.gz'))) {
      reps.ax_full_cleaned = { parts: [], missing: err('ax') };
      diag.ax_full_uncleaned = { parts: [], missing: err('ax') };
    } else {
      const frames = JSON.parse(gunzipSync(readFileSync(join(loadDir, 'ax_nodes.json.gz'))).toString('utf8')) as Array<{ frameId: string; url: string; nodes?: AXNode[]; error?: string }>;
      const failed = frames.filter(f => !f.nodes);
      if (failed.length) {
        const reason = `Accessibility.getFullAXTree failed for ${failed.map(f => `${f.url}: ${f.error}`).join('; ')}`;
        reps.ax_full_cleaned = { parts: [], missing: reason };
        diag.ax_full_uncleaned = { parts: [], missing: reason };
      } else {
        const ok = frames.map(f => ({ frameId: f.frameId, url: f.url, nodes: f.nodes! }));
        const cleaned = serializeFrames(ok, CLEANED);
        const saved = existsSync(join(loadDir, 'ax_full_cleaned.txt')) ? readFileSync(join(loadDir, 'ax_full_cleaned.txt'), 'utf8') : undefined;
        axReserialized = saved === cleaned.text;
        reps.ax_full_cleaned = { parts: [cleaned.text], entries: cleaned.kept.map(k => ({ role: k.role, name: k.name })) };
        diag.ax_full_uncleaned = { parts: [serializeFrames(ok, UNCLEANED).text] };
      }
    }
    const l0 = existsSync(join(loadDir, 'l0_snapshot.txt')) && !cap.l0?.isError ? readFileSync(join(loadDir, 'l0_snapshot.txt'), 'utf8') : undefined;
    const l0Payload = l0 ? payloadOf(l0) : undefined;
    const entries: Entry[] | undefined = l0Payload?.refs ? Object.values(l0Payload.refs as Record<string, { role: string; name: string }>).map(r => ({ role: l0AriaRole(r.role), name: r.name })) : undefined;
    reps.l0_snapshot = l0 ? { parts: [l0], entries } : { parts: [], missing: cap.l0?.isError ? 'snapshot returned an MCP error' : err('l0_snapshot') };
    diag.l0_text_field = typeof l0Payload?.text === 'string' ? { parts: [l0Payload.text] } : { parts: [], missing: 'no snapshot text field' };
    diag.l0_without_refs_map = l0 && l0Payload ? withoutRefs(l0, l0Payload) : { parts: [], missing: 'no snapshot' };
    const readTexts = truth.reads.map((_, i) => join(loadDir, `read_${i + 1}.txt`));
    const readsOk = readTexts.every(existsSync) && (cap.reads ?? []).every((r: { isError?: boolean }) => !r.isError);
    reps.l0_plus_reads = !l0 ? { parts: [], missing: 'l0_snapshot missing' }
      : readsOk ? { parts: [l0, ...readTexts.map(p => readFileSync(p, 'utf8'))], entries } : { parts: [], missing: 'a declared read failed or is missing' };
    const readPayloads = readsOk ? readTexts.map(p => payloadOf(readFileSync(p, 'utf8'))) : [];
    reps.py_cleaned_tree_historical = fileOr(hist, `historical serialiser not available: ${histMeta.reason ?? 'unknown'}`);
    diag.py_snapshot_historical = fileOr(histSnap, `historical serialiser not available: ${histMeta.reason ?? 'unknown'}`);
    diag.html_initial_lf = { parts: [fixture.toString('utf8').replace(/\r\n/g, '\n')] };
    return { reps, diag, capture: cap, l0Payload, readPayloads, axReserialized };
  }
  return { reps, diag, readPayloads: [] };
}

function countRows(page: string, load: number, name: string, rep: Rep) {
  const text = rep.parts.join('\n');
  const tokens = rep.missing ? undefined : rep.parts.map(countAll).reduce((a, b) => ({ cl100k_base: a.cl100k_base + b.cl100k_base, o200k_base: a.o200k_base + b.o200k_base }), { cl100k_base: 0, o200k_base: 0 });
  return TOKENIZERS.map(tokenizer => ({
    page, load, representation: name, tokenizer,
    tokens: tokens ? tokens[tokenizer] : null,
    parts: rep.missing ? '' : rep.parts.length,
    chars: rep.missing ? '' : rep.parts.reduce((a, p) => a + codePoints(p), 0),
    utf8_bytes: rep.missing ? '' : rep.parts.reduce((a, p) => a + Buffer.byteLength(p, 'utf8'), 0),
    sha256: rep.missing ? '' : sha(text),
    missing_reason: rep.missing ?? '',
  }));
}

const VOLATILE = [
  [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>'],
  [/\b[0-9a-f]{64}\b/g, '<sha256>'],
  [/("(?:page|pageId)": )\d+/g, '$1<tab>'],
] as const;
const stripVolatile = (text: string) => VOLATILE.reduce((t, [re, to]) => t.replace(re, to), text);

function flattenJson(value: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) flattenJson(v, prefix ? `${prefix}.${k}` : k, out);
  else out.set(prefix, JSON.stringify(value));
  return out;
}
function varyingFields(payloads: unknown[]): string[] {
  const maps = payloads.filter(Boolean).map(p => flattenJson(p));
  if (maps.length < 2) return [];
  const keys = new Set(maps.flatMap(m => [...m.keys()]));
  const varying = [...keys].filter(k => new Set(maps.map(m => m.get(k))).size > 1).map(k => k.replace(/^refs\.e\d+\./, 'refs.*.'));
  return [...new Set(varying)].sort();
}

export interface AnalyzeContext { here: string; truths: GroundTruth[]; fixtures: Map<string, Buffer> }

export function analyze(dir: string, ctx: AnalyzeContext): string {
  const run = readJson(join(dir, 'run.json'));
  const pages: string[] = run.pages.map((p: { page: string }) => p.page);
  const truths = new Map(ctx.truths.map(t => [t.page, t]));
  const loads = Array.from({ length: run.loads as number }, (_, i) => i + 1);
  const counts: Array<Record<string, unknown>> = [], diagCounts: Array<Record<string, unknown>> = [], truthRows: Array<Record<string, unknown>> = [];
  const truthBy = new Map<string, TruthResult[]>();
  const integrity: Array<Record<string, unknown>> = [];
  const volatility: Array<Record<string, unknown>> = [];
  for (const page of pages) {
    const truth = truths.get(page)!;
    const fixture = ctx.fixtures.get(truth.fixture)!;
    const perLoad = loads.map(load => assemble(dir, truth, load, fixture));
    perLoad.forEach((data, i) => {
      const load = loads[i];
      for (const name of REPRESENTATIONS) {
        const rep = data.reps[name];
        counts.push(...countRows(page, load, name, rep));
        if (rep.missing) { truthRows.push({ page, load, representation: name, missing_reason: rep.missing }); continue; }
        const result = checkRepresentation(rep.parts.join('\n'), truth, HANDLES.has(name) ? rep.entries ?? [] : undefined);
        (truthBy.get(`${page}\0${name}`) ?? truthBy.set(`${page}\0${name}`, []).get(`${page}\0${name}`)!).push(result);
        truthRows.push(truthRow(page, load, name, result));
      }
      for (const name of DIAGNOSTICS) diagCounts.push(...countRows(page, load, name, data.diag[name]));
      integrity.push({
        page, load, failed_attempts_before: data.capture?.failedAttempts?.length ?? 0, page_state_unchanged: data.capture?.state?.identical ?? '', ref_attributes_added: data.capture?.state?.refAttributesStripped ?? '',
        ax_reserialized_identical: data.axReserialized ?? '', viewport: data.capture?.env ? `${data.capture.env.innerWidth}x${data.capture.env.innerHeight}@${data.capture.env.devicePixelRatio}` : '',
        scroll: data.capture?.env ? `${data.capture.env.scrollX},${data.capture.env.scrollY}` : '', subresources: data.capture?.env?.resourceRequests?.length ?? '',
        read_truncated: data.readPayloads.map(p => p?.truncated).join('|'), errors: Object.keys(data.capture?.errors ?? {}).join('|'),
      });
    });
    const textsOf = (name: string) => perLoad.map(d => d.reps[name]?.missing ? undefined : d.reps[name].parts.join('\n'));
    for (const name of REPRESENTATIONS) {
      const texts = textsOf(name).filter((t): t is string => t !== undefined);
      volatility.push({
        page, representation: name, loads_measured: texts.length,
        identical_across_loads: texts.length > 1 ? new Set(texts).size === 1 : '',
        identical_after_ids_masked: texts.length > 1 ? new Set(texts.map(stripVolatile)).size === 1 : '',
        varying_payload_fields: name === 'l0_snapshot' ? varyingFields(perLoad.map(d => d.l0Payload)).join(' ') : name === 'l0_plus_reads' ? varyingFields(perLoad.map(d => d.readPayloads[0])).join(' ') : '',
      });
    }
  }
  const allCounts = counts as unknown as Count[];
  const comparisons: Comparison[] = [];
  for (const baseline of BASELINES) for (const tokenizer of TOKENIZERS) for (const name of REPRESENTATIONS) {
    if (name !== baseline) comparisons.push(compare(allCounts, pages, name, baseline, tokenizer));
  }
  const reversalRows = reversals(allCounts, pages, [...BASELINES], [...TOKENIZERS]);
  writeFileSync(join(dir, 'counts.csv'), toCsv(counts));
  writeFileSync(join(dir, 'diagnostics.csv'), toCsv(diagCounts));
  writeFileSync(join(dir, 'truth.csv'), toCsv(truthRows));
  writeFileSync(join(dir, 'integrity.csv'), toCsv(integrity));
  writeFileSync(join(dir, 'volatility.csv'), toCsv(volatility));
  writeFileSync(join(dir, 'reductions.csv'), toCsv(comparisons.flatMap(c => [
    ...c.perPage.map(p => ({ representation: c.representation, baseline: c.baseline, tokenizer: c.tokenizer, scope: p.page, numerator: p.repr, denominator: p.base, reduction: p.reduction, pages_used: 1 })),
    { representation: c.representation, baseline: c.baseline, tokenizer: c.tokenizer, scope: 'page_weighted_mean', numerator: '', denominator: '', reduction: c.pageWeightedMean ?? '', pages_used: c.pagesUsed },
    { representation: c.representation, baseline: c.baseline, tokenizer: c.tokenizer, scope: 'pooled', numerator: c.pooled?.numerator ?? '', denominator: c.pooled?.denominator ?? '', reduction: c.pooled?.reduction ?? '', pages_used: c.pagesUsed },
  ])));
  writeFileSync(join(dir, 'reversals.csv'), toCsv(reversalRows.length ? reversalRows.map(r => ({ ...r })) : [{ page: '', baseline: '', tokenizer: '', l0: '', l0PlusReads: '', base: '', note: 'no reversal' }]));
  const report = renderReport({ dir, run, pages, loads, counts: allCounts, diagCounts: diagCounts as unknown as Count[], comparisons, truthBy, reversalRows, integrity, volatility, ctx });
  writeFileSync(join(dir, 'report.md'), report);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest(run, dir, counts.length), null, 2));
  return `wrote ${dir}: ${counts.length} counts (${counts.filter(c => c.tokens === null).length} missing), report.md`;
}

function truthRow(page: string, load: number, name: string, r: TruthResult) {
  const opt = r.options.reduce((a, o) => ({ m: a.m + o.mounted_retained, mt: a.mt + o.mounted_total, n: a.n + o.not_mounted_retained, nt: a.nt + o.not_mounted_total }), { m: 0, mt: 0, n: 0, nt: 0 });
  return {
    page, load, representation: name,
    facts_retained: r.facts.retained, facts_total: r.facts.total, facts_missing: r.facts.missing.join(' '),
    options_mounted_retained: opt.m, options_mounted_total: opt.mt, options_not_mounted_retained: opt.n, options_not_mounted_total: opt.nt,
    options_missing: r.options.flatMap(o => o.missing.map(m => `${o.id}:${m}`)).join(' | '),
    masking_misses: r.masking.misses, sensitive_total: r.masking.total, leaked: r.masking.leaked.join(' '),
    targets_operable: r.operability?.operable ?? 'n/a', targets_total: r.operability?.total ?? 'n/a', targets_unique: r.operability?.unique ?? 'n/a',
    target_matches: r.operability?.detail.map(d => `${d.id}=${d.matches}`).join(' ') ?? 'n/a',
    hidden_exposed: r.hidden_exposed?.exposed ?? 'n/a', hidden_total: r.hidden_exposed?.total ?? 'n/a', hidden_exposed_ids: r.hidden_exposed?.ids.join(' ') ?? 'n/a',
    missing_reason: '',
  };
}

function analysisCommit() {
  const git = (...args: string[]) => { try { return execFileSync('git', args, { encoding: 'utf8' }).trim(); } catch { return 'unknown'; } };
  return { commit: git('rev-parse', 'HEAD'), dirtyFiles: git('status', '--porcelain', '--', ':!benchmarks/representation/results').split('\n').filter(Boolean).length };
}

function manifest(run: any, dir: string, countRowsN: number) {
  return {
    label: `real measurement, Waymark ${run.provenance.waymarkVersion} at commit ${run.provenance.shortCommit}${run.provenance.dirty ? ' (DIRTY TREE)' : ''}`,
    commit: run.provenance.commit, version: run.provenance.waymarkVersion, dirty: run.provenance.dirty,
    engine: run.browser, os: run.provenance.os, node: run.provenance.node, dependencies: run.provenance.dependencies,
    configOverrides: run.configOverrides, configOtherwise: run.configOtherwise, readiness: run.readiness, captureOrder: run.captureOrder,
    retryPolicy: run.retryPolicy ?? 'none (runs before the retry policy existed)', frameScope: run.frameScope, networkStubs: run.networkStubs, mcp: run.mcp, fixtureServer: run.fixtureServer,
    viewportFontsScroll: 'per load in integrity.csv and raw/<page>/load<n>/capture.json (env, platformFonts); fonts are the host defaults (no web fonts in the fixtures)',
    serialisation: run.serialisation, tokenizers: run.tokenizers, fixturesSha256: run.fixturesSha256, historical: run.historical,
    loads: run.loads, pages: run.pages, rounds: run.rounds, startedAt: run.startedAt, endedAt: run.endedAt,
    counts: { rows: countRowsN, expected: run.pages.length * run.loads * REPRESENTATIONS.length * TOKENIZERS.length },
    analysedAt: new Date().toISOString(), analysedWith: analysisCommit(), analysedFrom: dir.replace(/\\/g, '/').split('/').slice(-2).join('/'),
  };
}

interface ReportInput {
  dir: string; run: any; pages: string[]; loads: number[]; counts: Count[]; diagCounts: Count[]; comparisons: Comparison[];
  truthBy: Map<string, TruthResult[]>; reversalRows: ReturnType<typeof reversals>; integrity: Array<Record<string, unknown>>;
  volatility: Array<Record<string, unknown>>; ctx: AnalyzeContext;
}

function renderReport(input: ReportInput): string {
  const { run, pages, counts, diagCounts, comparisons, truthBy, reversalRows, integrity, volatility } = input;
  const means = pageMeans(counts), dmeans = pageMeans(diagCounts);
  const meanOf = (m: typeof means, page: string, rep: string, tok: string) => m.get(`${page}\0${rep}\0${tok}`);
  const fmtMean = (s: ReturnType<typeof means.get>) => s ? `${num(s.mean)}` : 'missing';
  const out: string[] = [];
  const p = run.provenance;
  out.push(`# E1 representation sizes: generated report`, '');
  out.push(`Measured with Waymark ${p.waymarkVersion}, commit \`${p.commit}\`${p.dirty ? ' **(dirty tree)**' : ''}, engine ${run.browser?.product ?? 'unknown'} (${run.browser?.executablePath ?? '?'}), ${p.os.version} ${p.os.release}, Node ${p.node}. ${pages.length} pages x ${run.loads} loads x ${REPRESENTATIONS.length} representations x ${TOKENIZERS.length} tokenizers = ${counts.length} counts (${counts.filter(c => c.tokens === null).length} missing). Tokenizer: ${run.tokenizers.implementation} ${run.tokenizers.version}. This file is generated by \`run.ts\`; do not edit.`, '');
  out.push('## Mean tokens per page (mean of loads)', '');
  for (const tok of TOKENIZERS) {
    out.push(`### ${tok}`, '');
    out.push(toMarkdown(['page', ...REPRESENTATIONS], pages.map(page => [page, ...REPRESENTATIONS.map(rep => fmtMean(meanOf(means, page, rep, tok)))]), ['l', ...REPRESENTATIONS.map(() => 'r' as const)]));
  }
  out.push('## Reductions', '', 'Per page `1 - T_repr / T_baseline` on load means; page-weighted mean over pages; pooled `1 - sum T_repr / sum T_baseline` with numerator / denominator. Negative = larger than the baseline.', '');
  for (const baseline of BASELINES) {
    out.push(`### against ${baseline}`, '');
    const reps = REPRESENTATIONS.filter(r => r !== baseline);
    const rows: string[][] = [];
    for (const rep of reps) for (const tok of TOKENIZERS) {
      const c = comparisons.find(x => x.representation === rep && x.baseline === baseline && x.tokenizer === tok)!;
      rows.push([rep, tok, ...pages.map(page => pct(c.perPage.find(pp => pp.page === page)?.reduction ?? null)), pct(c.pageWeightedMean), c.pooled ? `${pct(c.pooled.reduction)} (${num(c.pooled.numerator)} / ${num(c.pooled.denominator)})` : 'n/a', `${c.pagesUsed}`]);
    }
    out.push(toMarkdown(['representation', 'tokenizer', ...pages, 'page-weighted mean', 'pooled (num / den)', 'pages'], rows, ['l', 'l', ...pages.map(() => 'r' as const), 'r', 'r', 'r']));
    out.push('Pooled reduction per load (spread across the three reload rounds):', '');
    out.push(toMarkdown(['representation', 'tokenizer', ...input.loads.map(l => `load ${l}`)], reps.flatMap(rep => TOKENIZERS.map(tok => [rep, tok, ...pooledPerLoad(counts, pages, rep, baseline, tok).map(x => pct(x.reduction))]))));
  }
  out.push('## What each representation kept (ground truth)', '', 'Summed over pages, per load (all loads gave the same result unless a range is shown). Facts and options: retained / declared. Masking: secret values present / declared. Operability: targets with an actionable entry / declared (unique = exactly one entry). Hidden: hidden controls exposed as actionable / declared. n/a: the representation hands out no handles.', '');
  const agg = (rep: string, pick: (r: TruthResult) => [number, number] | undefined) => {
    const per = input.loads.map((_, li) => pages.map(page => truthBy.get(`${page}\0${rep}`)?.[li]).filter(Boolean).map(r => pick(r!)));
    if (per.some(list => list.some(v => v === undefined))) return 'n/a';
    const sums = per.map(list => (list as Array<[number, number]>).reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]));
    const xs = [...new Set(sums.map(s => s[0]))];
    return sums.length ? `${xs.length > 1 ? `${Math.min(...xs)}-${Math.max(...xs)}` : xs[0]} / ${sums[0][1]}` : 'missing';
  };
  out.push(toMarkdown(['representation', 'facts', 'options (mounted)', 'options (not mounted)', 'masking misses', 'targets operable', 'targets unique', 'hidden exposed'], REPRESENTATIONS.map(rep => [rep,
    agg(rep, r => [r.facts.retained, r.facts.total]),
    agg(rep, r => r.options.reduce((a, o) => [a[0] + o.mounted_retained, a[1] + o.mounted_total] as [number, number], [0, 0] as [number, number])),
    agg(rep, r => r.options.reduce((a, o) => [a[0] + o.not_mounted_retained, a[1] + o.not_mounted_total] as [number, number], [0, 0] as [number, number])),
    agg(rep, r => [r.masking.misses, r.masking.total]),
    agg(rep, r => r.operability ? [r.operability.operable, r.operability.total] : undefined),
    agg(rep, r => r.operability ? [r.operability.unique, r.operability.total] : undefined),
    agg(rep, r => r.hidden_exposed ? [r.hidden_exposed.exposed, r.hidden_exposed.total] : undefined),
  ])));
  out.push('Per page (load 1; see truth.csv for every load and the missing ids):', '');
  const cell = (r: TruthResult | undefined) => !r ? 'missing' : [`F ${r.facts.retained}/${r.facts.total}`, `O ${r.options.reduce((a, o) => a + o.mounted_retained, 0)}/${r.options.reduce((a, o) => a + o.mounted_total, 0)}`, `M ${r.masking.misses}/${r.masking.total}`, r.operability ? `T ${r.operability.operable}/${r.operability.total}` : 'T n/a', r.hidden_exposed ? `H ${r.hidden_exposed.exposed}/${r.hidden_exposed.total}` : 'H n/a'].join(', ');
  out.push(toMarkdown(['page', ...REPRESENTATIONS], pages.map(page => [page, ...REPRESENTATIONS.map(rep => cell(truthBy.get(`${page}\0${rep}`)?.[0]))])));
  out.push('## Reads reversing the saving', '');
  out.push(reversalRows.length ? toMarkdown(['page', 'baseline', 'tokenizer', 'L0', 'L0 + reads', 'baseline'], reversalRows.map(r => [r.page, r.baseline, r.tokenizer, num(r.l0), num(r.l0PlusReads), num(r.base)])) : 'None: on no page and baseline did the declared reads turn a saving into a loss.\n');
  out.push('## Stability across reloads', '', 'Token range (max - min) across loads, per page; 0 = identical counts.', '');
  for (const tok of TOKENIZERS) {
    out.push(`### ${tok}`, '');
    out.push(toMarkdown(['page', ...REPRESENTATIONS], pages.map(page => [page, ...REPRESENTATIONS.map(rep => { const s = meanOf(means, page, rep, tok); return s ? `${s.range} (${s.min}-${s.max})` : 'missing'; })])));
  }
  out.push('Text identity across loads (volatility.csv has the payload fields that varied):', '');
  out.push(toMarkdown(['page', 'representation', 'identical', 'identical after ids/hashes/tab ids masked', 'varying payload fields'], volatility.map(v => [String(v.page), String(v.representation), String(v.identical_across_loads), String(v.identical_after_ids_masked), String(v.varying_payload_fields || '')])));
  out.push('## Diagnostics (not part of the 216 counts)', '', '- `l0_text_field`: only the snapshot\'s `text` field (the compact text the 2026-12-09 script emulated), without the JSON envelope and `refs` map the agent also receives.', '- `l0_without_refs_map`: counterfactual, not a released output: the received tool result with its `refs` object emptied (`{}`); `l0_snapshot` minus this is what the refs map costs.', '- `ax_full_uncleaned`: AX rules 1-2 only (ignored and InlineTextBox nodes dropped; no splicing, no StaticText de-duplication).', '- `py_snapshot_historical`: the 2026-12-09 Python "waymark_snapshot", reproduced (historical, non-browser).', '- `html_initial_lf`: the fixture with CRLF turned into LF, which is what the 2026-12-09 script read.', '');
  for (const tok of TOKENIZERS) {
    out.push(`### ${tok} (mean of loads)`, '');
    out.push(toMarkdown(['page', 'l0_snapshot', ...DIAGNOSTICS], pages.map(page => [page, fmtMean(meanOf(means, page, 'l0_snapshot', tok)), ...DIAGNOSTICS.map(d => fmtMean(meanOf(dmeans, page, d, tok)))])));
  }
  out.push(...historicalSection(input));
  out.push('## Integrity checks per load', '');
  out.push(toMarkdown(Object.keys(integrity[0] ?? {}), integrity.map(row => Object.values(row).map(String))));
  return out.join('\n');
}

function historicalSection(input: ReportInput): string[] {
  const { pages, counts, diagCounts, ctx } = input;
  const csv = readFileSync(join(ctx.here, 'historical', 'results_20261209.csv'), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(l => l.split(','));
  const head = csv[0];
  const col = (name: string) => head.indexOf(name);
  const hist = (scenario: string, rep: string, tok: string) => Number(csv.find(r => r[col('scenario_id')] === scenario && r[col('representation')] === rep)?.[col(tok === 'cl100k_base' ? 'tokens_cl100k' : 'tokens_o200k')]);
  const truths = new Map(ctx.truths.map(t => [t.page, t]));
  const means = pageMeans(counts), dmeans = pageMeans(diagCounts);
  const sumOf = (m: typeof means, rep: string, tok: string) => pages.reduce((a, page) => a + (m.get(`${page}\0${rep}\0${tok}`)?.mean ?? NaN), 0);
  const out = ['## Comparison with the 2026-12-09 figures', '', 'Historical rows come from historical/results_20261209.csv (static HTML, Python rules). "Reproduced" rows run the same Python functions on the same files now. "Real" rows are this run. "Counterfactual" rows are not a released output (see diagnostics). Pooled over the pages in this run.', ''];
  const rows: string[][] = [];
  for (const tok of TOKENIZERS) {
    const hRaw = pages.reduce((a, page) => a + hist(truths.get(page)!.historical_scenario_id, 'raw_html', tok), 0);
    const hTree = pages.reduce((a, page) => a + hist(truths.get(page)!.historical_scenario_id, 'cleaned_a11y_tree', tok), 0);
    const hSnap = pages.reduce((a, page) => a + hist(truths.get(page)!.historical_scenario_id, 'waymark_snapshot', tok), 0);
    const line = (label: string, n: number, d: number) => rows.push([label, tok, num(n), num(d), pct(1 - n / d)]);
    line('historical: py snapshot vs raw HTML (CSV)', hSnap, hRaw);
    line('reproduced: py snapshot vs raw HTML (LF)', sumOf(dmeans, 'py_snapshot_historical', tok), sumOf(dmeans, 'html_initial_lf', tok));
    line('real: L0 as received vs html_initial', sumOf(means, 'l0_snapshot', tok), sumOf(means, 'html_initial', tok));
    line('real: L0 text field only vs html_initial', sumOf(dmeans, 'l0_text_field', tok), sumOf(means, 'html_initial', tok));
    line('counterfactual: L0 without refs map vs html_initial', sumOf(dmeans, 'l0_without_refs_map', tok), sumOf(means, 'html_initial', tok));
    line('historical: py snapshot vs py cleaned tree (CSV)', hSnap, hTree);
    line('reproduced: py snapshot vs py cleaned tree', sumOf(dmeans, 'py_snapshot_historical', tok), sumOf(means, 'py_cleaned_tree_historical', tok));
    line('real: L0 as received vs ax_full_cleaned', sumOf(means, 'l0_snapshot', tok), sumOf(means, 'ax_full_cleaned', tok));
    line('real: L0 text field only vs ax_full_cleaned', sumOf(dmeans, 'l0_text_field', tok), sumOf(means, 'ax_full_cleaned', tok));
    line('counterfactual: L0 without refs map vs ax_full_cleaned', sumOf(dmeans, 'l0_without_refs_map', tok), sumOf(means, 'ax_full_cleaned', tok));
    line('mixed: L0 as received vs py cleaned tree', sumOf(means, 'l0_snapshot', tok), sumOf(means, 'py_cleaned_tree_historical', tok));
    line('real vs historical baseline: ax_full_cleaned vs py cleaned tree', sumOf(means, 'ax_full_cleaned', tok), sumOf(means, 'py_cleaned_tree_historical', tok));
  }
  out.push(toMarkdown(['comparison', 'tokenizer', 'numerator', 'denominator', 'reduction'], rows, ['l', 'l', 'r', 'r', 'r']));
  const perPage: string[][] = [];
  for (const page of pages) {
    const sc = truths.get(page)!.historical_scenario_id;
    for (const tok of TOKENIZERS) perPage.push([page, tok,
      `${hist(sc, 'waymark_snapshot', tok)} / ${fmt(dmeans.get(`${page}\0py_snapshot_historical\0${tok}`)?.mean)}`,
      fmt(means.get(`${page}\0l0_snapshot\0${tok}`)?.mean), fmt(dmeans.get(`${page}\0l0_text_field\0${tok}`)?.mean),
      `${hist(sc, 'cleaned_a11y_tree', tok)} / ${fmt(means.get(`${page}\0py_cleaned_tree_historical\0${tok}`)?.mean)}`,
      fmt(means.get(`${page}\0ax_full_cleaned\0${tok}`)?.mean), fmt(dmeans.get(`${page}\0ax_full_uncleaned\0${tok}`)?.mean)]);
  }
  out.push('Per page tokens (historical CSV / reproduced now, then real):', '');
  out.push(toMarkdown(['page', 'tokenizer', 'py snapshot (CSV / now)', 'L0 as received', 'L0 text field', 'py cleaned tree (CSV / now)', 'ax_full_cleaned', 'ax_full_uncleaned'], perPage));
  return out;
}
const fmt = (x: number | undefined) => x === undefined || Number.isNaN(x) ? 'missing' : num(x);
