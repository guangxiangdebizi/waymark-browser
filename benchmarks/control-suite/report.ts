import { judge, METRICS, SOURCES, type Verdict } from './human.js';
import type { Measured } from './biometrics.js';

export interface ScenarioResult { id: string; title: string; runs: number; passed: number; ms: number[]; problems: string[] }
export interface ArmResult { id: string; title: string; measured: Measured; verdicts: Record<string, Verdict>; outside: string[]; judged: number }
export interface SuiteResult {
  schema: 'wm-control-suite/1';
  manifest: Record<string, unknown>;
  scenarios: ScenarioResult[];
  stages: Record<string, { n: number; p50?: number; p95?: number }>;
  arms: ArmResult[];
}

export function judgeArm(id: string, title: string, measured: Measured): ArmResult {
  const verdicts = Object.fromEntries(METRICS.map(spec => [spec.id, judge(spec, measured[spec.id]?.value)]));
  return { id, title, measured, verdicts, outside: METRICS.filter(spec => verdicts[spec.id] === 'outside').map(spec => spec.id), judged: METRICS.filter(spec => spec.human).length };
}

/** Whether the control says nothing: the arm of Waymark has to be inside more of the ranges than Playwright alone. */
export const controlIsBlind = (arms: readonly ArmResult[]): boolean => {
  const [own, control] = ['waymark', 'playwright'].map(id => arms.find(arm => arm.id === id));
  return own !== undefined && control !== undefined && own.outside.length >= control.outside.length;
};

const show = (value: number | undefined, digits = 1) => value === undefined ? 'n/a' : String(+value.toFixed(value !== 0 && Math.abs(value) < 10 ? 2 : digits));
const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

export function markdown(result: SuiteResult): string {
  const { manifest: m, scenarios, arms } = result, used = [...new Set(METRICS.flatMap(spec => spec.human ? [spec.human.source] : []))];
  const passed = scenarios.filter(item => item.passed === item.runs).length;
  const lines = [
    '# Control suite', '',
    `Waymark ${m.version} (${m.commit}${m.dirty ? ', with uncommitted changes' : ''}), ${m.browser}, ${m.headless ? 'headless' : 'with a window'}, ${m.os}, ${m.cpu}. Measured ${m.startedAt}. No model and no network were used.`, '',
    '## Hard pages', '', `${passed} of ${scenarios.length} scenarios passed in every run. The page's or the server's own record decides.`, '',
    '| Scenario | Passed | Median time | Problem |', '|---|---:|---:|---|',
    ...scenarios.map(item => `| ${cell(item.title)} | ${item.passed}/${item.runs} | ${show([...item.ms].sort((a, b) => a - b)[item.ms.length >> 1], 0)} ms | ${cell(item.problems[0] ?? '')} |`), '',
    '### Where the time of an action goes', '', '`settle` is what no other stage took: waiting for the page and checking the result. p95 needs 20 actions.', '',
    '| Stage | Actions | P50 | P95 |', '|---|---:|---:|---:|',
    ...Object.entries(result.stages).map(([stage, item]) => `| ${stage} | ${item.n} | ${show(item.p50, 0)} ms | ${item.p95 === undefined ? 'n/a' : `${show(item.p95, 0)} ms`} |`), '',
    '## Input as the page receives it', '',
    'The same clicks, text and scroll by each arm. A value is judged only where a figure about people has been published; a range is that of the people measured there and no test for bots.', '',
    `| Measure | ${arms.map(arm => arm.title).join(' | ')} | People | Source |`, `|---|${arms.map(() => '---:|').join('')}---|---|`,
    ...METRICS.map(spec => `| ${spec.label}${spec.unit ? ` (${spec.unit})` : ''} | ${arms.map(arm => `${show(arm.measured[spec.id]?.value)}${arm.verdicts[spec.id] === 'outside' ? ' **outside**' : ''}`).join(' | ')} | ${spec.human ? `${spec.human.low} to ${spec.human.high} (${spec.human.how})` : cell(spec.note ?? '')} | ${spec.human ? `${SOURCES[spec.human.source].authors.split(',')[0]} et al. ${SOURCES[spec.human.source].year}` : ''} |`), '',
    ...arms.map(arm => `- ${arm.title}: ${arm.judged - arm.outside.length} of ${arm.judged} judged measures are inside the range${arm.outside.length ? `; outside: ${arm.outside.map(id => METRICS.find(spec => spec.id === id)!.label.toLowerCase()).join('; ')}` : ''}.`), '',
    '### Sources', '', ...used.map(id => { const s = SOURCES[id]; return `- ${s.authors} (${s.year}). [${s.title}](${s.url}). ${s.where}. ${s.sample}.`; }), `- ${SOURCES.soukoreff2004.authors} (${SOURCES.soukoreff2004.year}). [${SOURCES.soukoreff2004.title}](${SOURCES.soukoreff2004.url}). ${SOURCES.soukoreff2004.where}.`, ''
  ];
  return lines.join('\n');
}
