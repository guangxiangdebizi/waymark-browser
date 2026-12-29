import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchingLines, searchLines } from '../src/browser/perception/searchLines.js';

test('read grep counts original lines, skips blanks and clips only the displayed text', () => {
  const head = 'a'.repeat(500);
  const text = '\r\nfirst\n \t\n' + head + 'needle\r\n\r\nneedle\r';
  assert.deepEqual(matchingLines(text, line => line.includes('needle')), {
    matches: 2, text: `4: ${head}…\n6: needle\r`
  });
  assert.deepEqual(matchingLines(' \n\t\r\n', () => true), { matches: 0, text: '' });
});

test('grep joins overlapping context in order and counts later hits without marking them', async () => {
  const lines = ['a', 'b', 'c', 'd', 'Hit', 'Hit', 'e', 'f', 'g', 'Hit', 'Hit', 'i', 'Hit'];
  const text = lines.join('\r\n');
  for (const regex of [false, true]) {
    const result = await searchLines(text, { pattern: 'hit', regex, context: 2, limit: 3 });
    assert.deepEqual(result, {
      total: 5, truncated: true,
      matches: lines.slice(2, 12).map((text, i) => ({ line: i + 3, text, match: [5, 6, 10].includes(i + 3) }))
    });
  }
});

test('grep includes blank lines and tests the entire line before clipping', async () => {
  const long = 'x'.repeat(4000), text = '\n' + long + 'a\r\n';
  const result = await searchLines(text, { pattern: '^$', regex: true, context: 10 });
  assert.deepEqual(result.matches, [
    { line: 1, text: '', match: true },
    { line: 2, text: long, match: false, clipped: true },
    { line: 3, text: '', match: true }
  ]);
  assert.deepEqual((await searchLines(text, { pattern: 'a' })).matches, [{ line: 2, text: long, match: true, clipped: true }]);
});
