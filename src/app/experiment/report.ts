import type { ResultRow } from './run.js';

/** One condition over all its runs, held against the base (#199). */
export interface ConditionSummary {
  condition: string; runs: number; failed: number; challenged: number; statuses: Record<string, number>;
  /** How many of the runs showed a sign. */
  signs: Record<string, number>;
  /** What the page read otherwise than in the base's run of the same round, in most rounds. Rounds have devices of their own. */
  differs: Record<string, { base: unknown; here: unknown }>;
  input?: { sameAsBase: number; points: number; bendPx: number; keyHeldMs: number; keySpreadMs: number };
  /** Two-sided chance of a difference in checks this large if the factor did nothing (Fisher's exact test). */
  p?: number;
}

const flat = (value: unknown, name = '', out: Record<string, string> = {}): Record<string, string> => {
  if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) flat(item, name ? `${name}.${key}` : key, out);
  else out[name] = String(value);
  return out;
};
const count = (list: string[]) => list.reduce<Record<string, number>>((all, item) => ({ ...all, [item]: (all[item] ?? 0) + 1 }), {});
const usual = (list: string[]): string | undefined => Object.entries(count(list)).sort((a, b) => b[1] - a[1]).find(([, n]) => n > list.length / 2)?.[0];
const mean = (list: number[]) => Math.round(list.reduce((a, b) => a + b, 0) / (list.length || 1) * 10) / 10;

/** Fisher's exact test for a of n against b of m. */
export function fisher(a: number, n: number, b: number, m: number): number {
  const logs = [0];
  for (let i = 1; i <= n + m; i++) logs.push(logs[i - 1] + Math.log(i));
  const choose = (total: number, k: number) => logs[total] - logs[k] - logs[total - k], hits = a + b;
  const chance = (x: number) => Math.exp(choose(n, x) + choose(m, hits - x) - choose(n + m, hits)), here = chance(a);
  let sum = 0;
  for (let x = Math.max(0, hits - m); x <= Math.min(n, hits); x++) if (chance(x) <= here * (1 + 1e-9)) sum += chance(x);
  return Math.min(1, sum);
}

export function summarize(rows: ResultRow[]): ConditionSummary[] {
  const groups = new Map<string, ResultRow[]>();
  for (const row of rows) groups.set(row.condition, [...groups.get(row.condition) ?? [], row]);
  const good = (list: ResultRow[] = []) => list.filter(row => row.outcome), base = good(groups.get('base')), looks = new Map(base.map(row => [row.repeat, flat(row.outcome!.look ?? {})]));
  const baseInput = new Map(base.map(row => [row.repeat, row.outcome!.input?.hash]));
  const checked = (list: ResultRow[]) => list.filter(row => row.outcome!.challenge).length;
  return [...groups].map(([condition, all]) => {
    const done = good(all), pairs = done.flatMap(row => { const was = looks.get(row.repeat); return was ? [{ was, is: flat(row.outcome!.look ?? {}) }] : []; }), names = new Set(pairs.flatMap(({ was, is }) => [...Object.keys(was), ...Object.keys(is)])), differs: ConditionSummary['differs'] = {}, input = done.flatMap(row => row.outcome!.input ?? []);
    for (const name of names) {
      const other = pairs.filter(({ was, is }) => was[name] !== is[name]);
      if (other.length > pairs.length / 2) differs[name] = { base: usual(other.map(({ was }) => was[name])) ?? 'varies', here: usual(other.map(({ is }) => is[name])) ?? 'varies' };
    }
    const statuses: Record<string, number> = {};
    for (const row of done) for (const [status, n] of Object.entries(row.outcome!.statuses)) statuses[status] = (statuses[status] ?? 0) + n;
    return {
      condition, runs: all.length, failed: all.length - done.length, challenged: checked(done), statuses, signs: count(done.flatMap(row => row.outcome!.signs ?? [])), differs: condition === 'base' ? {} : differs,
      ...(input.length ? { input: { sameAsBase: done.filter(row => row.outcome!.input && baseInput.get(row.repeat) === row.outcome!.input.hash).length, points: mean(input.map(item => item.points)), bendPx: mean(input.map(item => item.bendPx)), keyHeldMs: mean(input.map(item => item.keyHeldMs)), keySpreadMs: mean(input.map(item => item.keySpreadMs)) } } : {}),
      ...(condition === 'base' || !done.length || !base.length ? {} : { p: Number(fisher(checked(done), done.length, checked(base), base.length).toPrecision(2)) })
    };
  });
}

const cut = (value: unknown, n = 60) => { const text = String(value); return text.length > n ? `${text.slice(0, n - 1)}…` : text; };
/** The table by factor, as Markdown. */
export function table(rows: ResultRow[], skipped: Array<{ factor: string; value: string; why: string }> = []): string {
  const all = summarize(rows), one = rows[0];
  const line = (item: ConditionSummary) => [item.condition, `${item.runs - item.failed}${item.failed ? ` (+${item.failed} failed)` : ''}`, `${item.challenged} (${Math.round(100 * item.challenged / Math.max(1, item.runs - item.failed))}%)`, item.p === undefined ? '' : item.p < 0.0001 ? '<0.0001' : String(item.p), item.input ? `${item.input.sameAsBase} of ${item.runs - item.failed}` : '',
    Object.entries(item.statuses).map(([status, n]) => `${status}×${n}`).join(' '), Object.entries(item.signs).map(([sign, n]) => `${sign} ${n}`).join(', '),
    Object.entries(item.differs).map(([name, { base, here }]) => `${name}: ${cut(base, 40)} → ${cut(here, 40)}`).slice(0, 6).join('; ')].map(cell => cell.replaceAll('|', '\\|')).join(' | ');
  return [
    `# ${one?.experiment ?? 'experiment'}`, '', `Target: ${one?.target}. Release ${one?.release}, ${one?.engine ?? 'engine unknown'}. ${rows.length} runs. A check means that the target asked for one; the test site does so by rules of its own (src/app/experiment/detector.ts), which are not those of any real site.`, '',
    '| Condition | Runs | Check asked | p against base | Same input as base | Status codes | Signs seen (runs) | What the page read differently |', '|---|---|---|---|---|---|---|---|', ...all.map(item => `| ${line(item)} |`), '',
    ...(skipped.length ? ['Not run:', ...skipped.map(({ factor, value, why }) => `- ${factor}=${value}: ${why}`), ''] : []),
    ...(all.some(item => item.runs - item.failed < 10) ? ['Conditions with fewer than ten runs show a tendency at most.', ''] : [])
  ].join('\n');
}
