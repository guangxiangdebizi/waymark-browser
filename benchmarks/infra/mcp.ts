/**
 * Run once per checkout, e.g. node --import tsx benchmarks/infra/mcp.ts ../before
 * and node --import tsx benchmarks/infra/mcp.ts . Measure #185 reply fitting
 * alone, without browser, network or the final serialization of the envelope.
 */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import type { LeftOutField } from '../../src/mcp/replyBudget.js';

const root = resolve(process.argv[2] ?? '.');
const { KeptReplies, ENVELOPE_CHARS } = await import(pathToFileURL(resolve(root, 'src/mcp/replyBudget.ts')).href) as typeof import('../../src/mcp/replyBudget.js');
const budget = 24_000 - ENVELOPE_CHARS;
const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const run = (rows: number) => {
  const reply = { items: Array.from({ length: rows }, (_, row) => ({ text: `Paragraph ${row} says something of its own.` })) };
  const fit = (kept: InstanceType<typeof KeptReplies>) => kept.fit(reply, budget, 'bench') as typeof reply & { leftOut: LeftOutField[] };
  // Count JSON output separately: characters of transient work, not peak or resident bytes.
  let serializedChars = 0;
  const stringify = JSON.stringify, kept = new KeptReplies();
  let result;
  try {
    JSON.stringify = ((...args: Parameters<typeof stringify>) => {
      const encoded = stringify(...args);
      serializedChars += encoded?.length ?? 0;
      return encoded;
    }) as typeof stringify;
    result = fit(kept);
  } finally { JSON.stringify = stringify; }
  assert.ok(stringify(result).length <= budget);
  const all = [...result.items];
  for (let next: string | undefined = result.leftOut[0].rest; next;) {
    const part = kept.rest(next, 'bench', budget) as typeof result;
    all.push(...part.items);
    next = part.leftOut?.[0].rest;
  }
  assert.deepEqual(all, reply.items);
  const wall: number[] = [], cpu: number[] = [];
  for (let i = 0; i < 5; i++) {
    const store = new KeptReplies(), start = performance.now(), before = process.cpuUsage();
    const cut = fit(store);
    const used = process.cpuUsage(before);
    wall.push(performance.now() - start);
    cpu.push((used.user + used.system) / 1000);
    assert.equal(cut.items.length, result.items.length);
  }
  return { rows, listed: result.items.length, inputChars: stringify(reply).length, serializedChars, wallMs: median(wall), cpuMs: median(cpu) };
};
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
console.log(JSON.stringify({ commit, node: process.version, budget, samples: 5, results: [500, 1500, 3000].map(run) }, null, 2));
