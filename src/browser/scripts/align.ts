import { textTemplate, urlTemplate } from './template.js';
import { works, type StepTarget, type TracedRun, type TracedStep } from './trace.js';

/**
 * Which steps of several runs are the same step. They are matched by what was done to what, not by position, so a
 * detour or a second try in one run moves nothing in the others (Needleman-Wunsch; steps that differ are never paired).
 */
const EXACT = 4, FORM = 3, ANY = 1;
/** One of many things of the same kind: which one it is may be what a run was about. A button or a tab is a command. */
const ITEM_ROLES = new Set(['link', 'option', 'row', 'cell', 'gridcell', 'listitem', 'treeitem']);
/** So many runs are looked for when the caller names no session. Every pair of runs is compared. */
export const USUAL_RUNS = 12;

const label = (target: StepTarget): string => (target.name ?? target.text ?? '').trim();

function targetScore(a: StepTarget | undefined, b: StepTarget | undefined): number {
  if (!a || !b) return a === b ? EXACT : 0;
  if ((a.frame ?? 0) !== (b.frame ?? 0) || (a.nth ?? 0) !== (b.nth ?? 0) || (a.selector ?? '') !== (b.selector ?? '')) return 0;
  if (a.role && b.role && a.role !== b.role) return 0;
  const [x, y] = [label(a), label(b)];
  if (x.toLowerCase() === y.toLowerCase()) return EXACT;
  if (textTemplate([x, y])) return FORM;
  return a.role && a.role === b.role && ITEM_ROLES.has(a.role) && x && y ? ANY : 0;
}

export function stepScore(a: TracedStep, b: TracedStep): number {
  if (a.kind !== b.kind || a.unusable || b.unusable) return 0;
  if (a.kind === 'navigate') {
    if (a.url === b.url) return EXACT;
    const form = urlTemplate([a.url!, b.url!]);
    return form ? form.loose ? ANY : FORM : 0;
  }
  if (a.rest.key !== b.rest.key || a.rest.button !== b.rest.button || a.rest.direction !== b.rest.direction) return 0;
  if (!a.target && !b.target && JSON.stringify([a.rest.at, a.rest.from]) !== JSON.stringify([b.rest.at, b.rest.from])) return 0;
  return targetScore(a.target, b.target);
}

export interface Alignment { score: number; /** For each step of the first run, the step of the second that it is, or -1. */ match: number[] }

export function alignPair(a: readonly TracedStep[], b: readonly TracedStep[]): Alignment {
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  const pair = a.map(x => b.map(y => stepScore(x, y)));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], pair[i][j] ? pair[i][j] + best[i + 1][j + 1] : 0);
    }
  }
  const match = new Array<number>(a.length).fill(-1);
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (best[i][j] === best[i + 1][j]) i++;
    else if (best[i][j] === best[i][j + 1]) j++;
    else match[i++] = j++;
  }
  return { score: best[0][0], match };
}

/** A step as each run did it: `steps[r]` is undefined where run `r` did not. */
export interface Column { steps: Array<TracedStep | undefined>; everywhere: boolean }
export interface LineUp { columns: Column[]; dropped: Array<{ run: number; step: TracedStep }> }

const isField = (step: TracedStep) => (step.kind === 'fill' || step.kind === 'select') && Boolean(step.target);

/** Compares every run with the one that has most in common with all others. */
export function lineUp(runs: readonly TracedRun[]): LineUp {
  const lists = runs.map(run => run.steps);
  const pairs = lists.map(a => lists.map(b => alignPair(a, b)));
  const totals = pairs.map(row => row.reduce((sum, item) => sum + item.score, 0));
  // Of equals the last one: it is the newest form of the page.
  const base = totals.lastIndexOf(Math.max(...totals));
  const used = lists.map(() => new Set<number>());
  const placed: Array<{ order: [number, number]; column: Column }> = [];
  for (const i of lists[base].keys()) {
    const found = lists.map((_, run) => run === base ? i : pairs[base][run].match[i]);
    if (found.some(at => at < 0)) continue;
    found.forEach((at, run) => used[run].add(at));
    if (lists[base][i].unusable) continue;
    placed.push({ order: [i, 0], column: { steps: found.map((at, run) => lists[run][at]), everywhere: true } });
  }
  placed.push(...looseFields(lists, base, used, pairs[base].map(item => item.match)));
  placed.sort((x, y) => x.order[0] - y.order[0] || x.order[1] - y.order[1]);
  const dropped = lists.flatMap((steps, run) => steps.flatMap((step, at) => used[run].has(at) ? [] : [{ run, step }]));
  return { columns: placed.map(item => item.column), dropped };
}

/**
 * Fields filled in another order, or not in every run. The order of the fields of one form does not matter, so a field
 * is found again wherever a run filled it; one that some runs left out becomes an input that may be left out.
 */
function looseFields(lists: TracedStep[][], base: number, used: Array<Set<number>>, matches: number[][]): Array<{ order: [number, number]; column: Column }> {
  const out: Array<{ order: [number, number]; column: Column }> = [];
  for (const run of [base, ...lists.keys()].filter((item, i) => i === 0 || item !== base)) {
    for (const [at, step] of lists[run].entries()) {
      if (used[run].has(at) || !isField(step) || step.unusable) continue;
      const found = lists.map((steps, other) => other === run ? at : steps.findLastIndex((item, i) => !used[other].has(i) && isField(item) && stepScore(step, item) === EXACT));
      // The same field as a step that is there already: a second try, not another field.
      if (lists[run].some((item, i) => i !== at && used[run].has(i) && isField(item) && stepScore(step, item) === EXACT)) continue;
      found.forEach((i, other) => { if (i >= 0) used[other].add(i); });
      const before = run === base ? at : matches[run].findLastIndex(i => i >= 0 && i < at);
      out.push({ order: [before, 1 + out.length], column: { steps: found.map((i, other) => i < 0 ? undefined : lists[other][i]), everywhere: found.every(i => i >= 0) } });
    }
  }
  return out;
}

export const droppedWork = (line: LineUp) => line.dropped.filter(item => works(item.step));
