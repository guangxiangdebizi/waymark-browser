import { madeWith } from '../shared/manifest.js';
import type { ClassifierReport } from './classify.js';
import type { LayeredReport } from './layered.js';
import { layeredMarkdown } from './layeredReport.js';
import type { Share } from './metrics.js';
import type { SolverReport } from './solve.js';
import { OUTCOMES, SURFACES, type TakeoverRow } from './takeover.js';

export interface ChallengeResult { schema: 'wm-challenge-bench/1'; manifest: Record<string, unknown>; classifier?: ClassifierReport; layers?: LayeredReport; solvers?: SolverReport; takeover?: TakeoverRow[] }

const percent = (value: number | undefined) => value === undefined ? 'n/a' : `${(100 * value).toFixed(1)}%`;
const of = (item: Share) => `${item.hits}/${item.n} = ${percent(item.rate)}${item.interval ? ` (95%: ${percent(item.interval[0])} to ${percent(item.interval[1])})` : ''}`;

function classifier(report: ClassifierReport): string[] {
  const answers = Object.keys(Object.values(report.matrix)[0]), score = (value: number | undefined) => value === undefined ? 'n/a' : value.toFixed(3);
  return [
    '## One-time codes and challenges', '',
    `${report.pages} generated pages: ${report.templates} templates in each of four classes, in four languages, seed \`${report.seed}\`. The labels come from the generator; no person has labelled them. The four languages of a template have the same structure, so pages are not independent of each other and the intervals are too narrow where all four go wrong together.`, '',
    `| Page | ${answers.map(name => `taken as: ${name}`).join(' | ')} |`, `|---|${answers.map(() => '---:|').join('')}`, ...Object.entries(report.matrix).map(([truth, row]) => `| ${truth} | ${answers.map(name => row[name]).join(' | ')} |`), '',
    '"otp form" is a fact Waymark notes and nothing acts on by itself; a plain form with few fields has it too.', '',
    '| Decision | Precision | Recall | F1 |', '|---|---:|---:|---:|', ...Object.entries(report.decision.classes).map(([name, item]) => `| ${name} | ${score(item.precision)} | ${score(item.recall)} | ${score(item.f1)} |`), `| mean of the two (macro) | | | ${score(report.decision.macroF1)} |`, '',
    `- **One-time-code pages taken for a challenge: ${of(report.otpMisLock)}.** This is the gate. By language: ${Object.entries(report.misLockByLanguage).map(([name, item]) => `${name} ${item.hits}/${item.n}`).join(', ')}.`,
    `- One-time codes that did not reach the site: ${of(report.otpFlowBlocked)}.`, `- Plain forms taken for a challenge: ${of(report.plainMisLock)}.`,
    `- Challenges not noticed, by kind: ${Object.entries(report.missedByWidget).map(([name, item]) => `${name} ${item.hits}/${item.n}`).join(', ')}.`, ''
  ];
}

function solvers(report: SolverReport): string[] {
  const seconds = (ms: number | undefined) => ms === undefined ? 'n/a' : `${(ms / 1000).toFixed(1)} s`;
  return [
    '## Local solvers, first try', '', `${report.perKind} samples of each kind, drawn from seed \`${report.seed}\` for this measurement, read with ${report.library}. The server judges the first answer. They are no copies of a provider's challenges, and say nothing about how a solver does there.`, '',
    '| Kind | Right at first try | Handed to the AI or a person | Not noticed | Median time | P90 |', '|---|---:|---:|---:|---:|---:|',
    ...Object.entries(report.kinds).map(([kind, item]) => `| ${kind} | ${of(item.firstTry)} | ${of(item.handedOff)} | ${item.notRecognised} | ${seconds(item.ms.p50)} | ${seconds(item.ms.p90)} |`), '',
    ...Object.entries(report.kinds).map(([kind, item]) => `- ${kind}: ${Object.entries(item.byLevel).map(([level, value]) => `${level} ${value.hits}/${value.n}`).join(', ')}.`), ''
  ];
}

function takeover(rows: TakeoverRow[]): string[] {
  const cell = (surface: string, outcome: string) => { const own = rows.filter(row => row.surface === surface && row.outcome === outcome); return `${own.filter(row => row.ok).length}/${own.length}`; };
  const failed = rows.filter(row => !row.ok);
  return [
    '## A person takes over', '', 'An agent on the MCP server has a form half filled in when the challenge comes. The site counts what it receives. A round is right when the agent was held off meanwhile, nothing was written, the tab is still the agent\'s with what it had filled in, the agent was told how it ended, and the order was placed exactly once if the challenge was passed, and not at all otherwise.', '',
    `| Ended | ${SURFACES.join(' | ')} |`, `|---|${SURFACES.map(() => '---:|').join('')}`, ...OUTCOMES.map(outcome => `| ${outcome} | ${SURFACES.map(surface => cell(surface, outcome)).join(' | ')} |`), '',
    '`native`: the input goes straight into the tab. `projected`: through the live view of the tab in Waymark.', '',
    `Written during a pause: ${rows.reduce((sum, row) => sum + row.writesDuringPause, 0)}. Placed more than once: ${rows.filter(row => row.submissions > 1).length}.`, '',
    `| Starting state | Right | Pause, median |`, '|---|---:|---:|', ...[...new Set(rows.map(row => row.state))].map(state => { const own = rows.filter(row => row.state === state), pauses = own.flatMap(row => row.pauseMs ?? []).sort((x, y) => x - y); return `| ${state} | ${own.filter(row => row.ok).length}/${own.length} | ${pauses.length ? `${(pauses[Math.floor(pauses.length / 2)] / 1000).toFixed(1)} s` : 'n/a'} |`; }), '',
    ...failed.slice(0, 40).map(row => `- ${row.surface}, ${row.outcome}, ${row.state}: ${row.problem ?? Object.entries(row.checks).filter(([, good]) => !good).map(([name]) => name).join(', ')}`), ...(failed.length ? [''] : [])
  ];
}

export function markdown(result: ChallengeResult): string {
  return ['# Challenges: telling them apart, local solvers, taking over', '', `${madeWith(result.manifest)}, ${result.manifest.headless ? 'headless' : 'with a window'}. Measured ${result.manifest.startedAt}. Pages of this repository on 127.0.0.1 only.`, '',
    ...(result.classifier ? classifier(result.classifier) : []), ...(result.layers ? layeredMarkdown(result.layers) : []), ...(result.solvers ? solvers(result.solvers) : []), ...(result.takeover ? takeover(result.takeover) : [])].join('\n');
}
