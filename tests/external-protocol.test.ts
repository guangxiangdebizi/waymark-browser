import test from 'node:test';
import assert from 'node:assert/strict';
import { ExternalNavigation } from '../src/app/external-protocol.js';
import { agentPresses, agentPressing, appAddress } from '../src/core/appAddress.js';

test('external navigation requires a fresh matching intent and a registered handler', () => {
  let time = 0;
  const policy = new ExternalNavigation(() => time);
  const url = 'waymark-test://play';
  const appName = () => 'fixture';
  assert.equal(policy.consume(url, appName), false);
  policy.input('mouseMove');
  policy.navigation(url, false);
  assert.equal(policy.consume(url, appName), false);
  policy.input('keyDown');
  time = 4999;
  policy.navigation(url, false);
  assert.equal(policy.consume(url + 'other', appName), false);
  assert.equal(policy.consume(url, appName), true);
  assert.equal(policy.consume(url, appName), false);
  time = 5000;
  policy.navigation(url, false);
  assert.equal(policy.consume(url, appName), false);
  policy.navigation(url, true);
  assert.equal(policy.consume(url, () => ''), false);
  policy.navigation(url, true);
  assert.equal(policy.consume(url, () => { throw Error(); }), false);
  policy.navigation(url, true);
  assert.equal(policy.consume(url, appName), true);
});

test('browser-local and relative URLs are never external targets', () => {
  for (const url of ['https://example.org', 'about:blank', 'DATA:text/plain,x', 'blob:https://example.org/id',
    'file:///tmp/x', 'chrome-extension://id/x', 'devtools://devtools', 'view-source:https://example.org', '/relative']) {
    assert.equal(appAddress(url), undefined, url);
  }
  assert.equal(appAddress('mailto:contact@example.org'), 'mailto:contact@example.org');
});

test('the press of an agent starts nothing, also right after one of a person (#497)', () => {
  let time = 0;
  const policy = new ExternalNavigation(() => time), url = 'waymark-test://play', may = () => { policy.navigation(url, false); return policy.consume(url, () => 'fixture'); };
  policy.input('mouseUp');
  time = 1000;
  policy.input('mouseUp', true);
  assert.equal(may(), false);
  time = 2000;
  policy.input('mouseUp');
  assert.equal(may(), true, 'a person who presses the same link later');
  const first = agentPresses(7), second = agentPresses(7);
  first();
  assert.deepEqual([agentPressing(7), agentPressing(8)], [true, false]);
  second();
  assert.equal(agentPressing(7), false);
});
