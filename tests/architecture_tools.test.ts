import assert from 'node:assert/strict';
import test from 'node:test';
import { lineCount, sizeVerdict, typeScriptMetrics } from '../scripts/source-metrics.mjs';

test('size metrics use physical lines and count TypeScript bodies independently of signatures', () => {
  assert.equal(lineCount(''), 0);
  assert.equal(lineCount('one\r\n\r\n'), 2);
  const source = [
    'class Example {',
    '  method(',
    '    value: string',
    '  ) {',
    '    return value;',
    '  }',
    '  arrow = () => 1;',
    '}',
    'const helpers = {',
    '  method() {',
    '    return () => {',
    '      return 2;',
    '    };',
    '  },',
    '};',
    'const assigned = () => (',
    '  3',
    ');',
  ].join('\r\n') + '\r\n';
  const measures = typeScriptMetrics('sample.ts', source);
  assert.equal(measures.lines, 18);
  assert.deepEqual(measures.functions.map(({ name, lines }) => [name, lines]), [
    ['Example::method', 3],
    ['Example::arrow', 1],
    ['helpers::method', 5],
    ['helpers::method::<anonymous>', 3],
    ['assigned', 3],
  ]);
});

test('the size ratchet rejects growth and new oversize items, then reports baselines to remove', () => {
  assert.equal(sizeVerdict(80, 80), 'pass');
  assert.equal(sizeVerdict(81, 80), 'reject');
  assert.equal(sizeVerdict(100, 80, 99), 'reject');
  assert.equal(sizeVerdict(99, 80, 99), 'pass');
  assert.equal(sizeVerdict(98, 80, 99), 'lower');
  assert.equal(sizeVerdict(80, 80, 99), 'remove');
  assert.equal(sizeVerdict(600, 600), 'pass');
  assert.equal(sizeVerdict(601, 600), 'reject');
});
