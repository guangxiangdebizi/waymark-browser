import test from 'node:test';
import assert from 'node:assert/strict';
import { InputActor } from '../src/browser/InputActor.js';
import { HumanKeyboard } from '../src/browser/HumanKeyboard.js';
import { scanSource } from '../scripts/check-arch-gates.mjs';

test('input boundary: no direct devices, including aliases and destructuring', () => {
  for (const snippet of ['page.mouse.down()', 'p.keyboard.press("a")', 'page["touchscreen"].tap(1,2)', 'const {mouse:m} = page']) {
    assert.ok(scanSource('src/browser/Other.ts', snippet).some(v => v.rule === 'input-port'), snippet);
  }
  // Nor around the executors: through DevTools, or through Playwright, whose own click is always a mouse.
  for (const snippet of ["cdp.send('Input.dispatchTouchEvent', {})", "session.send('Input.insertText', { text })", 'await locator.click({ timeout })', "scope.locator('#go').click()", "page.getByText('Go').first().tap()", 'submit.click()', "input.press('Enter')", "page.dblclick('#go')"]) {
    assert.deepEqual(scanSource('src/challenge/other.ts', snippet).map(v => v.rule), ['input-port'], snippet);
  }
  for (const snippet of ["locator.fill('x')", 'hands.click(form.submit)', "press(page, 'Enter')", 'el.focus()', "cdp.send('Page.enable')", "method === 'Input.insertText'"]) {
    assert.deepEqual(scanSource('src/challenge/other.ts', snippet), [], snippet);
  }
  for (const path of ['src/browser/input/TouchExecutor.ts', 'src/browser/input/ReplayExecutor.ts']) {
    assert.deepEqual(scanSource(path, "cdp.send('Input.dispatchTouchEvent', {})"), []);
    assert.deepEqual(scanSource(path, 'page.mouse.down()').map(v => v.rule), ['input-port'], 'the mouse of Playwright belongs to one executor');
  }
});

test('seed 42: pointer, hold and key sequence at the Playwright boundary', async t => {
  let seed = 42;
  t.mock.method(Math, 'random', () => (seed = seed * 16807 % 2147483647) / 2147483647);
  const events: unknown[] = [];
  const record = (name: string) => async (...args: unknown[]) => { events.push([name, ...args]); };
  const page = {
    mouse: { move: record('move'), down: record('down'), up: record('up') },
    waitForTimeout: record('wait'),
    keyboard: {down: record('kd'), up: record('ku'), insertText: record('insert')}
  } as any;
  await new InputActor({minSteps: 3, maxSteps: 6, minDelayMs: 0, maxDelayMs: 0}).invoke({page, x: 41, y: 25});
  await new HumanKeyboard({typoChance: 0, tier: 'fast'}).type(page, 'ab');
  // Captured on base 9eba318, before separating delivery.
  assert.deepEqual(events, [
    ['move', 10.546998079654585, 6.616997223440551], ['move', 30.287738820395326, 18.654034260477587],
    ['move', 41, 25], ['move', 41, 25], ['down', {button:'left'}], ['wait', 29], ['up', {button:'left'}],
    ['kd', 'a'], ['ku', 'a'], ['kd', 'b'], ['ku', 'b']
  ]);
});
