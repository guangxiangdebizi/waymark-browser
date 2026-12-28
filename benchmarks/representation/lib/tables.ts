/**
 * Table arithmetic (pure). A page's value for a representation is the mean of its loads (reloads estimate stability;
 * they are not extra pages). Reduction against a baseline B:
 *   per page:            r_p = 1 - mean_p(T_repr) / mean_p(T_B)
 *   page-weighted mean:  mean over pages of r_p
 *   pooled:              1 - sum_p mean_p(T_repr) / sum_p mean_p(T_B)   (numerator and denominator reported)
 * A page where either side is missing is left out of that comparison and the number of pages used is reported.
 */
export interface Count { page: string; load: number; representation: string; tokenizer: string; tokens: number | null; missing?: string }

export interface Spread { n: number; mean: number; min: number; max: number; range: number }

export function spread(values: number[]): Spread | null {
  if (!values.length) return null;
  const min = Math.min(...values), max = Math.max(...values);
  return { n: values.length, mean: values.reduce((a, b) => a + b, 0) / values.length, min, max, range: max - min };
}

export function pageMeans(counts: Count[]): Map<string, Spread | null> {
  const groups = new Map<string, number[]>();
  const keys = new Set<string>();
  for (const c of counts) {
    const key = `${c.page}\0${c.representation}\0${c.tokenizer}`;
    keys.add(key);
    if (c.tokens !== null) (groups.get(key) ?? groups.set(key, []).get(key)!).push(c.tokens);
  }
  return new Map([...keys].map(key => [key, spread(groups.get(key) ?? [])]));
}

export interface Comparison {
  representation: string;
  baseline: string;
  tokenizer: string;
  perPage: Array<{ page: string; repr: number; base: number; reduction: number }>;
  pagesUsed: number;
  pagesMissing: string[];
  pageWeightedMean: number | null;
  pooled: { numerator: number; denominator: number; reduction: number } | null;
}

export function compare(counts: Count[], pages: string[], representation: string, baseline: string, tokenizer: string): Comparison {
  const means = pageMeans(counts);
  const perPage: Comparison['perPage'] = [];
  const pagesMissing: string[] = [];
  for (const page of pages) {
    const r = means.get(`${page}\0${representation}\0${tokenizer}`), b = means.get(`${page}\0${baseline}\0${tokenizer}`);
    // A page counts only when every load of both sides was measured.
    const complete = (s: Spread | null | undefined, rep: string) => s && s.n === counts.filter(c => c.page === page && c.representation === rep && c.tokenizer === tokenizer).length;
    if (!r || !b || !complete(r, representation) || !complete(b, baseline) || b.mean === 0) { pagesMissing.push(page); continue; }
    perPage.push({ page, repr: r.mean, base: b.mean, reduction: 1 - r.mean / b.mean });
  }
  const numerator = perPage.reduce((a, p) => a + p.repr, 0), denominator = perPage.reduce((a, p) => a + p.base, 0);
  return {
    representation, baseline, tokenizer, perPage, pagesUsed: perPage.length, pagesMissing,
    pageWeightedMean: perPage.length ? perPage.reduce((a, p) => a + p.reduction, 0) / perPage.length : null,
    pooled: perPage.length && denominator > 0 ? { numerator, denominator, reduction: 1 - numerator / denominator } : null,
  };
}

/** Pooled reduction computed separately for each load index (one value per reload round), to show its spread. */
export function pooledPerLoad(counts: Count[], pages: string[], representation: string, baseline: string, tokenizer: string): Array<{ load: number; reduction: number | null }> {
  const loads = [...new Set(counts.map(c => c.load))].sort((a, b) => a - b);
  return loads.map(load => {
    let num = 0, den = 0;
    for (const page of pages) {
      const r = counts.find(c => c.page === page && c.load === load && c.representation === representation && c.tokenizer === tokenizer);
      const b = counts.find(c => c.page === page && c.load === load && c.representation === baseline && c.tokenizer === tokenizer);
      if (!r || !b || r.tokens === null || b.tokens === null) return { load, reduction: null };
      num += r.tokens; den += b.tokens;
    }
    return { load, reduction: den > 0 ? 1 - num / den : null };
  });
}

export interface Reversal { page: string; baseline: string; tokenizer: string; l0: number; l0PlusReads: number; base: number }

/** L0 alone is shorter than the baseline, but L0 plus the declared reads is not. */
export function reversals(counts: Count[], pages: string[], baselines: string[], tokenizers: string[]): Reversal[] {
  const means = pageMeans(counts);
  const out: Reversal[] = [];
  for (const page of pages) for (const baseline of baselines) for (const tokenizer of tokenizers) {
    const get = (rep: string) => means.get(`${page}\0${rep}\0${tokenizer}`)?.mean;
    const l0 = get('l0_snapshot'), plus = get('l0_plus_reads'), base = get(baseline);
    if (l0 === undefined || plus === undefined || base === undefined) continue;
    if (l0 < base && plus >= base) out.push({ page, baseline, tokenizer, l0, l0PlusReads: plus, base });
  }
  return out;
}

export const pct = (x: number | null | undefined, digits = 2) => x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(digits)}%`;
export const num = (x: number, digits = 1) => Number.isInteger(x) ? String(x) : x.toFixed(digits);

export function toCsv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return '';
  const headers = Object.keys(rows[0]);
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(','), ...rows.map(row => headers.map(h => cell(row[h])).join(','))].join('\n') + '\n';
}

export function toMarkdown(headers: string[], rows: string[][], align?: Array<'l' | 'r'>): string {
  const sep = headers.map((_, i) => (align?.[i] ?? 'l') === 'r' ? '---:' : '---');
  return [`| ${headers.join(' | ')} |`, `|${sep.join('|')}|`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n') + '\n';
}
