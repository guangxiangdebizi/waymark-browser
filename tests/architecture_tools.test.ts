import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { scanSource, scanTree } from '../scripts/check-arch-gates.mjs';
import { lineCount, sizeVerdict, typeScriptMetrics } from '../scripts/source-metrics.mjs';
import { buildWidgetDetectJs } from '../src/challenge/widgetDetector.js';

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

test('architecture gate: no-swallowed-string-escape catches \\s/\\. in string/template literals and clears src/', () => {
  assert.deepEqual(scanTree('src'), []);
  const bad = [
    "const s = `const re = /^\\s+$/;`;",
    "const s = `a ${x} \\d+`;",
    "const s = 'foo\\.bar';"
  ];
  for (const code of bad) {
    const violations = scanSource('src/example.ts', code);
    assert.ok(violations.some(v => v.rule === 'no-swallowed-string-escape'), `expected violation for: ${code}`);
  }
  const ok = [
    "const re = /^\\s+$/;",
    "const s = String.raw`const re = /^\\s+$/;`;",
    "const s = `hello\\n${x.replace(/^\\s+/g, '')}\\u4e00\\x20`;",
    "const s = `const re = /^\\\\s+$/;`;",
    "const s = String.raw`prefix` + `ok\\0`;"
  ];
  for (const code of ok) {
    assert.deepEqual(scanSource('src/example.ts', code), [], `unexpected violation for: ${code}`);
  }
  const rawInterleaved = "const s = String.raw`\\s` + `${'bad\\s'}`;";
  assert.ok(scanSource('src/example.ts', rawInterleaved).some(v => v.rule === 'no-swallowed-string-escape'));
});

test('architecture gate: connect-over-cdp-requires-is-local rejects connectOverCDP without { isLocal: true }', () => {
  const missing = scanSource('src/example.ts', `await chromium.connectOverCDP('http://127.0.0.1:9222');`);
  assert.ok(missing.some(v => v.rule === 'connect-over-cdp-requires-is-local'));
  const falsy = scanSource('src/example.ts', `await chromium.connectOverCDP(url, { isLocal: false });`);
  assert.ok(falsy.some(v => v.rule === 'connect-over-cdp-requires-is-local'));
  const ok = scanSource('src/example.ts', `await chromium.connectOverCDP(url, { isLocal: true, timeout: 30000 });`);
  assert.deepEqual(ok, []);
});

test('widgetDetector browser script runs in a clean VM without bundler helpers like __name', () => {
  const script = buildWidgetDetectJs(false);
  assert.equal(script.includes('__name'), false);
  const result = vm.runInNewContext(script, {
    document: { querySelectorAll: () => [], images: [], body: null },
    RegExp,
  });
  assert.equal(result, null);
});
