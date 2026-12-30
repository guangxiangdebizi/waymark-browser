import { madeWith } from '../shared/manifest.js';
import type { LayeredReport, LayeredRow } from './layered.js';
import type { Share } from './metrics.js';
import { random } from './seed.js';

const percent = (value: number | undefined) => value === undefined ? 'n/a' : `${(100 * value).toFixed(1)}%`, score = (value: number | undefined) => value === undefined ? 'n/a' : value.toFixed(3);
const part = (item: Share) => `${item.hits}/${item.n}`, list = (group: Record<string, Share>) => Object.entries(group).map(([name, item]) => `${name} ${part(item)}`).join(', ');
const clusters = (item: Share & { templates: number; clusters: [number, number] }, of: number) => `${part(item)} = ${percent(item.rate)}, in ${item.templates} of ${of} templates (95% over templates: ${percent(item.clusters[0])} to ${percent(item.clusters[1])})`;
const WITHHELD = { nothing: 'everything', structure: 'title, words and their amount only', 'code-form': 'all but the recognition of a form for a code' };

export function layeredMarkdown(report: LayeredReport): string[] {
  const classes = Object.keys(report.matrix);
  return [
    '## The layered set (E5a)', '',
    `${report.pages} generated pages: four classes, ${report.templates} templates each with a structure of their own, in ${[...new Set(report.rows.map(row => row.language))].join(', ')}; five templates of each class in each layer. Seed \`${report.seed}\`, set \`${report.set.slice(0, 16)}\`. The runtime decides on ${WITHHELD[report.withheld]}. The labels come from the generator until two people have labelled the pages. The languages of a template differ in their words only, so intervals are over templates.`, '',
    `| Made as | ${classes.map(name => `taken for: ${name}`).join(' | ')} | Precision | Recall | F1 |`, `|---|${classes.map(() => '---:|').join('')}---:|---:|---:|`,
    ...classes.map(name => `| ${name} | ${classes.map(said => report.matrix[name][said]).join(' | ')} | ${score(report.classes[name].precision)} | ${score(report.classes[name].recall)} | ${score(report.classes[name].f1)} |`), '',
    `Right: ${part(report.accuracy)} = ${percent(report.accuracy.rate)}; macro-F1 ${score(report.macroF1)}. The class puts two things together: an open challenge job, and the noted fact "some form asks for a code", which nothing acts on by itself. On the first alone: check F1 ${score(report.decision.classes.check.f1)}, no check F1 ${score(report.decision.classes['no check'].f1)}, macro-F1 ${score(report.decision.macroF1)}.`, '',
    `- **One-time-code pages held up as a check: ${clusters(report.codeHeldUp, report.templates)}.** By language: ${list(report.codeByLanguage)}. By layer: ${list(report.codeByLayer)}.${report.codeHeldUp.upperIfNone === undefined ? '' : ` None in ${report.templates} independent templates still allows up to ${percent(report.codeHeldUp.upperIfNone)} (one-sided 95%).`}`,
    `- By what they share with a check: ${list(report.codeByTrait)}.`,
    `- Codes that did not reach the server as typed: ${part(report.codeBlocked)}. Calls that did not come back: ${part(report.codeStuck)}.`,
    `- Other forms held up as a check: ${part(report.plainHeldUp)}: ${list(report.plainByTrait)}.`,
    `- **Checks not noticed: ${clusters(report.missed, report.templates)}.** By language: ${list(report.missedByLanguage)}. By layer: ${list(report.missedByLayer)}. By kind: ${list(report.missedByWidget)}. ${list(report.missedByMarkup)}.`,
    `- Checks beside a code not noticed: ${part(report.bothMissed)}: ${list(report.bothByTrait)}.`, '',
    '| Wrong decision, by template | Layer | What | Shares with the other side | Languages |', '|---|---|---|---|---|', ...wrong(report.rows).map(([name, layer, what, traits, languages]) => `| ${name} | ${layer} | ${what} | ${traits} | ${languages} |`), ''
  ];
}

/** Every template with a wrong decision once, with the languages in which it was wrong. */
function wrong(rows: readonly LayeredRow[]): string[][] {
  const off = rows.filter(row => row.locked !== (row.label === 'challenge' || row.label === 'both')), names = [...new Set(off.map(row => `${row.label} ${row.template}`))];
  return names.map(name => { const own = off.filter(row => `${row.label} ${row.template}` === name); return [name, own[0].layer, own[0].widget, own[0].traits.join(', ') || 'nothing in common', own.map(row => row.language).join(', ')]; });
}

export interface Arm { name: string; manifest: Record<string, unknown>; report: LayeredReport }
/** The arms beside each other on the same pages, and what each one changes against the first. */
export function armsMarkdown(arms: readonly Arm[]): string {
  const [first] = arms, strange = arms.filter(arm => arm.report.set !== first.report.set);
  if (strange.length) throw new Error(`${strange.map(arm => arm.name).join(', ')} looked at another set than ${first.name}.`);
  const line = (what: string, of: (report: LayeredReport) => string) => `| ${what} | ${arms.map(arm => of(arm.report)).join(' | ')} |`, languages = Object.keys(first.report.codeByLanguage);
  const changed = (arm: Arm, label: string, hit: (row: LayeredRow) => boolean): string => {
    const pairs = first.report.rows.filter(row => row.label === label).map(before => ({ before, after: arm.report.rows.find(row => row.id === before.id)! })), more = pairs.filter(pair => !hit(pair.before) && hit(pair.after)).length, fewer = pairs.filter(pair => hit(pair.before) && !hit(pair.after)).length;
    const [low, high] = difference(pairs.map(pair => ({ cluster: pair.before.template, by: Number(hit(pair.after)) - Number(hit(pair.before)) })), first.report.seed);
    return `${more - fewer >= 0 ? '+' : ''}${(100 * (more - fewer) / pairs.length).toFixed(1)} points (${(100 * low).toFixed(1)} to ${(100 * high).toFixed(1)}); ${more} pages more, ${fewer} fewer`;
  };
  return ['# E5a: a code asked for, or a check to pass?', '', `The same ${first.report.pages} pages for every arm (set \`${first.report.set.slice(0, 16)}\`, seed \`${first.report.seed}\`), each page once. Labels from the generator, not from people.`, '',
    ...arms.map(arm => `- **${arm.name}**: ${madeWith(arm.manifest)}; decides on ${WITHHELD[arm.report.withheld]}.`), '',
    `| | ${arms.map(arm => arm.name).join(' | ')} |`, `|---|${arms.map(() => '---:|').join('')}`,
    line('**One-time-code pages held up**', r => `**${part(r.codeHeldUp)}**`), line('95% over templates', r => `${percent(r.codeHeldUp.clusters[0])} to ${percent(r.codeHeldUp.clusters[1])}`), ...languages.map(name => line(`in ${name}`, r => part(r.codeByLanguage[name]))),
    line('Codes that did not reach the server', r => part(r.codeBlocked)), line('Calls that did not come back', r => part(r.codeStuck)), line('Other forms held up', r => part(r.plainHeldUp)), line('**Checks not noticed**', r => `**${part(r.missed)}**`), line('95% over templates', r => `${percent(r.missed.clusters[0])} to ${percent(r.missed.clusters[1])}`), ...languages.map(name => line(`in ${name}`, r => part(r.missedByLanguage[name]))),
    line('Checks beside a code not noticed', r => part(r.bothMissed)), line('Check or not, macro-F1', r => score(r.decision.macroF1)), line('Four classes, right', r => percent(r.accuracy.rate)), line('Four classes, macro-F1', r => score(r.macroF1)), '',
    `Against ${first.name}, on the same pages, with 95% intervals over templates:`, '',
    ...arms.slice(1).flatMap(arm => [`- ${arm.name}, codes held up: ${changed(arm, 'otp', row => row.locked)}.`, `- ${arm.name}, checks not noticed: ${changed(arm, 'challenge', row => !row.locked)}.`]), ''].join('\n');
}

export function difference(cases: ReadonlyArray<{ cluster: number; by: number }>, seed: string, draws = 4000): [low: number, high: number] {
  const groups = [...new Set(cases.map(item => item.cluster))].map(name => { const own = cases.filter(item => item.cluster === name); return { sum: own.reduce((sum, item) => sum + item.by, 0), n: own.length }; }), r = random(`${seed}/difference`);
  const means = Array.from({ length: draws }, () => { let sum = 0, n = 0; for (let i = 0; i < groups.length; i++) { const group = groups[r.int(0, groups.length - 1)]; sum += group.sum; n += group.n; } return sum / n; }).sort((a, b) => a - b);
  return [means[Math.floor(draws * 0.025)], means[Math.ceil(draws * 0.975) - 1]];
}
