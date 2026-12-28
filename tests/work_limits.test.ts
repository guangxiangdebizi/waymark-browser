import assert from 'node:assert/strict';
import test from 'node:test';
import { fixedLimits, WORK_LIMITS } from './fixtures/workLimits.js';

// #220: a fixed number that a caller cannot raise refused a job that needed one large document. Those that are left are
// listed with the reason they stay, so a new one is either a default that can be changed or has to say why it is there.

const known = WORK_LIMITS.flatMap(({ at }) => at);

test('every fixed limit a call can meet is listed with its reason', t => {
  const found = fixedLimits();
  t.diagnostic(`${found.length} fixed limits, ${WORK_LIMITS.length} reasons`);
  assert.deepEqual(found.filter(limit => !known.includes(limit)), [], 'make it a default that the caller or a setting can raise, or enter it in WORK_LIMITS (tests/fixtures/workLimits.ts) with the reason it stays');
  assert.deepEqual(known.filter(limit => !found.includes(limit)), [], 'these are gone; take them out of WORK_LIMITS');
  assert.equal(new Set(known).size, known.length, 'one reason each');
  for (const { why } of WORK_LIMITS) assert.ok(why.length > 30, why);
});

test('the scan sees the ways a ceiling is written', () => {
  // The five of the issue, as they stood in 0.34.0.
  const before = `const steps = z.array(stepSchema).min(1).max(25);
    const a = { timeoutMs: z.number().int().min(100).max(30000).optional(), maxChars: z.number().int().min(1).max(EVALUATE_MAX_CHARS).optional(), name: z.string().max(80) };
    export const EVALUATE_MAX_CHARS = 2_000_000;
    const timeout = Math.max(100, Math.min(30000, Math.floor(options.timeoutMs ?? 10000)));
    if (!input.steps.length || input.steps.length > 25) { throw usage('batch needs between 1 and 25 steps.'); }`;
  assert.deepEqual(fixedLimits.inText(before), ['EVALUATE_MAX_CHARS = 2_000_000', 'Math.min(30000, Math.floor(options.timeoutMs ?? 10000))', 'input.steps.length > 25',
    'z.array(stepSchema).min(1).max(25)', 'z.number().int().min(1).max(EVALUATE_MAX_CHARS)', 'z.number().int().min(100).max(30000)']);
  assert.deepEqual(fixedLimits.inText(`const RULES = [{ most: 20, of: 'phases', why: 'long' }];`), [`{ most: 20, of: 'phases', why: 'long' }`], 'and one that stands in a table of rules');
});
