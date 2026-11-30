import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRefs, grepMatcher, imageSize, matchesSite } from '../src/browser/BrowserRuntime.js';
import { openedByCaller } from '../src/audit/Actor.js';

// Issue #6, second section: the pure parts (argument checks, site patterns, grep, image sizes, tab ownership).

test('malformed refs fail at once with what to send instead', () => {
  assert.throws(() => checkRefs({ kind: 'fill', fields: [{ ref: 'e1=Tom', value: '' }] }), /Invalid ref "e1=Tom": it looks like REF=VALUE\. Pass fields as \[\{"ref": "e1"/);
  assert.throws(() => checkRefs({ kind: 'click', ref: 'button' }), /Invalid ref "button": refs look like e12/);
  assert.throws(() => checkRefs({ kind: 'fill', fields: [] }), /fill needs fields/);
  assert.throws(() => checkRefs({ kind: 'fill' }), /fill needs fields/);
  assert.doesNotThrow(() => checkRefs({ kind: 'fill', fields: [{ ref: 'e1', value: 'a=b' }, { ref: 'e22', value: '' }] }));
  assert.doesNotThrow(() => checkRefs({ kind: 'press' }));
  assert.doesNotThrow(() => checkRefs({ kind: 'type' }));
});

test('site patterns: substring (case-insensitive) or /regex/; bad regexes match nothing', () => {
  assert.equal(matchesSite('https://Intranet.example.com/form', ['intranet.example.com']), true);
  assert.equal(matchesSite('https://shop.example.com/', ['/^https:\\/\\/(www\\.)?example\\.com\\//']), false);
  assert.equal(matchesSite('https://example.com/a', ['/^https:\\/\\/(www\\.)?example\\.com\\//']), true);
  assert.equal(matchesSite('https://example.com/', ['/(/']), false);
  assert.equal(matchesSite('https://example.com/', ['']), false);
  assert.equal(matchesSite('https://example.com/', undefined), false);
});

test('grep: case-insensitive substring, or /regex/flags; an invalid regex is refused', () => {
  assert.equal(grepMatcher('Refund')('Full REFUND within 30 days'), true);
  assert.equal(grepMatcher('/total:\\s*\\d+/')('Total: 42'), false);
  assert.equal(grepMatcher('/total:\\s*\\d+/i')('Total: 42'), true);
  assert.equal(grepMatcher('/a/g')('a'), true);
  assert.equal(grepMatcher('/a/g')('a'), true, 'a global regex must not keep state between lines');
  assert.throws(() => grepMatcher('/(/'), /Invalid grep pattern/);
});

test('image sizes from PNG and JPEG headers', () => {
  const png = Buffer.alloc(33);
  png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(0x0d0a1a0a, 4); png.write('IHDR', 12); png.writeUInt32BE(1200, 16); png.writeUInt32BE(657, 20);
  assert.deepEqual(imageSize(png), { width: 1200, height: 657 });
  // SOI, APP0 (length 16), SOF0 with height 300 and width 640.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Array(14).fill(0), 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x02, 0x80, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(jpeg), { width: 640, height: 300 });
  assert.equal(imageSize(Buffer.from('not an image')), undefined);
});

test('tabs mine: same agent, same session when the caller has one; an unidentified caller owns nothing', () => {
  const tabs = [
    { id: 1 },
    { id: 2, openedBy: { agent: 'codex', session: 's1' } },
    { id: 3, openedBy: { agent: 'codex', session: 's2' } },
    { id: 4, openedBy: { agent: 'claude-code', session: 's1' } },
    { id: 5, openedBy: { agent: 'unknown' } }
  ];
  assert.deepEqual(openedByCaller(tabs, { agent: 'codex', session: 's1' }).map(tab => tab.id), [2]);
  assert.deepEqual(openedByCaller(tabs, { agent: 'codex' }).map(tab => tab.id), [2, 3]);
  assert.deepEqual(openedByCaller(tabs, { agent: 'unknown' }).map(tab => tab.id), []);
});
