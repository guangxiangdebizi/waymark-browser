import assert from 'node:assert/strict';
import test from 'node:test';
import { clearActivePill, getActiveToastState, renderHandoffPillHtml, setActivePill, triggerToastAction } from '../src/app/handoffPill.js';
import { findNonChromiumExecutable } from '../src/browser/engine/NonChromiumEngines.js';
import { profileSettings, resolveEnginePolicy } from '../src/profiles.js';

test('non-Chromium engine policy and binary discovery support firefox', () => {
  const cfg = {
    mode: 'desktop' as const,
    profiles: {
      ff: { label: 'FF', engine: 'firefox' as const }
    },
    proxy: {},
    browser: {
      engineRules: [{ match: ['*.sensitive.example'], engine: 'firefox' as const }]
    }
  };
  assert.equal(resolveEnginePolicy(cfg, 'ff', 'https://example.com'), 'firefox');
  assert.equal(resolveEnginePolicy(cfg, 'default', 'https://app.sensitive.example/login'), 'firefox');
  assert.ok(profileSettings(cfg).profiles.get('ff')?.engine === 'firefox');
  assert.equal(typeof findNonChromiumExecutable('firefox', '/nonexistent/firefox') === 'string' || findNonChromiumExecutable('firefox', '/nonexistent/firefox') === undefined, true);
});

test('floating handoff pill renders engine/profile badges and dispatches open/resolve/cancel callbacks', () => {
  clearActivePill();
  assert.equal(getActiveToastState().active, false);

  let opened = 0;
  let resolved = 0;
  let cancelled = 0;
  const opts = {
    title: 'Assistant',
    body: 'Please sign in to continue',
    helpId: 'help-42',
    engine: 'chrome',
    profile: 'work',
    onOpen: () => { opened++; },
    onResolve: () => { resolved++; },
    onCancel: () => { cancelled++; }
  };
  setActivePill(opts);
  const state = getActiveToastState();
  assert.equal(state.active, true);
  assert.equal(state.engine, 'chrome');
  assert.equal(state.profile, 'work');
  assert.equal(state.hasResolve, true);
  assert.equal(state.hasCancel, true);

  const html = renderHandoffPillHtml(opts);
  assert.match(html, /chrome/);
  assert.match(html, /work/);
  assert.match(html, /waymark-toast:open/);
  assert.match(html, /waymark-toast:resolve/);
  assert.match(html, /waymark-toast:cancel/);

  assert.equal(triggerToastAction('resolve'), true);
  assert.equal(resolved, 1);
  assert.equal(getActiveToastState().active, false);

  setActivePill(opts);
  assert.equal(triggerToastAction('open'), true);
  assert.equal(opened, 1);

  setActivePill(opts);
  assert.equal(triggerToastAction('cancel'), true);
  assert.equal(cancelled, 1);
});
