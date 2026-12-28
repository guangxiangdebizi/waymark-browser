import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FACTORS } from '../../core/experiment.js';
import { BUILT_IN, conditionsOf, type Matrix } from './matrix.js';
import { table } from './report.js';
import { runExperiment, type ResultRow } from './run.js';
import { probeSite } from './site.js';

/** `waymark experiment …` (cli/src/waymark_browser/commands/experiment_cmd.py), also `node dist/app/experiment/main.js`. */
const HELP = `experiment factors                       the layers and their values
experiment run --matrix subtract|add|FILE [--repeat 10] [--seed 1] [--parallel 1] [--out FOLDER]
experiment report FILE.jsonl               the table by factor
experiment record [--out FOLDER]           pointer movement of a person, for input.model=replay`;

function options(args: string[]): { words: string[]; named: Record<string, string> } {
  const words: string[] = [], named: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) named[args[i].slice(2)] = args[++i] ?? ''; else words.push(args[i]);
  return { words, named };
}
const wholeNumber = (text: string | undefined, usual: number, name: string): number => {
  const value = text === undefined ? usual : Number(text);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} is a whole number.`);
  return value;
};
const lines = (file: string): ResultRow[] => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as ResultRow);

export async function main(args: string[], say: (line: string) => void = line => console.log(line)): Promise<void> {
  const { words: [command, file], named } = options(args), out = resolve(named.out ?? './data/experiments');
  if (command === 'factors') {
    for (const { id, values, usual, about, waiting } of FACTORS) say(`${id.padEnd(40)} ${values.map(value => value === usual ? `[${value}]` : value).join(' ').padEnd(24)} ${about}${waiting ? ` (${Object.entries(waiting).map(([value, why]) => `${value}: ${why}`).join('; ')})` : ''}`);
    return;
  }
  if (command === 'report' && file) { say(table(lines(file))); return; }
  if (command === 'record') { await record(out, say); return; }
  if (command !== 'run' || !named.matrix) { say(HELP); if (command) process.exitCode = 2; return; }
  const matrix = Object.hasOwn(BUILT_IN, named.matrix) ? BUILT_IN[named.matrix] : JSON.parse(readFileSync(named.matrix, 'utf8')) as Matrix;
  if (named.dry !== undefined) { for (const { label } of conditionsOf(matrix).conditions) say(label); return; }
  const results = join(out, `${matrix.name.replace(/[^\w-]+/g, '-')}-${new Date().toISOString().slice(0, 19).replaceAll(':', '')}.jsonl`);
  const { rows, skipped } = await runExperiment({ matrix, repeat: wholeNumber(named.repeat, 10, 'repeat'), seed: wholeNumber(named.seed, 1, 'seed'), parallel: wholeNumber(named.parallel, 1, 'parallel'), file: results, say });
  writeFileSync(results.replace(/\.jsonl$/, '.md'), table(rows, skipped));
  say(`${results}\n${results.replace(/\.jsonl$/, '.md')}`);
}

async function record(out: string, say: (line: string) => void): Promise<void> {
  const site = await probeSite();
  say(`Open ${site.url}/record in the browser you use every day and click the dots with your mouse.`);
  const recordings = await site.recording();
  mkdirSync(out, { recursive: true });
  let n = 1;
  while (existsSync(out) && readdirSync(out).includes(`recordings-${n}.json`)) n++;
  const file = join(out, `recordings-${n}.json`);
  writeFileSync(file, JSON.stringify(recordings));
  say(`Saved to ${file}. Name it in a matrix: "recordings": ${JSON.stringify(file)}`);
  await site.close();
}

if (process.argv[1] && /experiment[\\/]main\.(?:js|ts)$/.test(process.argv[1])) main(process.argv.slice(2)).then(() => process.exit(process.exitCode ?? 0), (error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
