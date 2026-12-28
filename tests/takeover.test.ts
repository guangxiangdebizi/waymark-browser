import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { scanSource } from '../scripts/check-arch-gates.mjs';
import { copilotHtml } from '../src/web/copilot.js';

test('takeover is independent of the planner, including in the browser', () => {
  const html = copilotHtml(1);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/);
  assert.match(html, /src="\/assets\/copilot.js"/);
  assert.match(readFileSync('src/app/shell/copilot.js','utf8'), /from '.\/copilot-input.js'/);
  assert.match(readFileSync('src/app/shell/copilot-input.js','utf8'), /pointermove/);
  for (const name of ['HumanKeyboard', 'InputActor', 'HumanDrag', 'typingCadence']) {
    for (const path of ['src/http/copilotApi.ts','src/http/liveContacts.ts','src/browser/input/LiveContact.ts']) {
      const violations = scanSource(path, "import * as plan from '../browser/" + name + ".js'");
      assert.ok(violations.some(v => v.rule === 'manual-only'));
    }
  }
});
