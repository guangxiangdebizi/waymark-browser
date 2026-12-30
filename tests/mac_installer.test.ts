import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const script = readFileSync('installer/install-macos.sh', 'utf8');

test('the Mac installer braces a variable before a character outside ASCII', () => {
  // bash 3.2, the only one on a Mac, reads "$system，" as a variable called "system，" in some locales and stops there.
  const wrong = script.split('\n').flatMap((line, index) => /\$[A-Za-z_]\w*[^\x00-\x7f]/.test(line) ? [`${index + 1}: ${line.trim()}`] : []);
  assert.deepEqual(wrong, []);
});

test('the Mac installer uses nothing that bash 3.2 does not have', () => {
  const code = script.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
  for (const [what, pattern] of Object.entries({
    'associative arrays': /\b(?:declare|local|typeset) -[a-zA-Z]*A/, 'case conversion': /\$\{\w+(?:,,?|\^\^?)[^}]*\}/, 'mapfile': /\b(?:mapfile|readarray)\b/, '|&': /\|&/, '&>>': /&>>/
  })) assert.doesNotMatch(code, pattern, what);
  assert.ok(!script.includes('\r'), 'bash stops at a carriage return');
});

test('what the Mac installer starts by itself is checked against a pinned sum', () => {
  for (const name of ['NODE', 'UV']) for (const arch of ['arm64', 'x64']) assert.match(script, new RegExp(`^${name}_SHA_${arch}=[0-9a-f]{64}$`, 'm'));
  assert.match(script, /^main "\$@"$/m, 'a download that ends early must not run half of it');
  assert.ok(script.trimEnd().endsWith('main "$@"'));
});
