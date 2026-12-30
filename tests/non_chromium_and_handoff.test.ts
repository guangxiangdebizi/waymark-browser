import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { errors } from 'playwright-core';
import { clearActivePill, getActiveToastState, renderHandoffPillHtml, setActivePill, triggerToastAction } from '../src/app/handoffPill.js';
import { buildNonChromiumPrefs, findNonChromiumExecutable, geckoLaunchError, geckoUserAgent } from '../src/browser/engine/NonChromiumEngines.js';
import { loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { WaymarkError } from '../src/errors.js';
import { profileSettings, resolveEnginePolicy } from '../src/profiles.js';
import { removeDir } from './fixtures/removeDir.js';

test('non-Chromium engine policy, prefs, and binary discovery support camoufox and firefox', () => {
  const cfg = {
    mode: 'desktop' as const,
    profiles: {
      fox: { label: 'Fox', engine: 'camoufox' as const },
      ff: { label: 'FF', engine: 'firefox' as const }
    },
    proxy: {},
    browser: {
      engineRules: [{ match: ['*.sensitive.example'], engine: 'camoufox' as const }]
    }
  };
  assert.equal(resolveEnginePolicy(cfg, 'fox', 'https://example.com'), 'camoufox');
  assert.equal(resolveEnginePolicy(cfg, 'ff', 'https://example.com'), 'firefox');
  assert.equal(resolveEnginePolicy(cfg, 'default', 'https://app.sensitive.example/login'), 'camoufox');
  assert.ok(profileSettings(cfg).profiles.get('fox')?.engine === 'camoufox');

  const root = mkdtempSync(join(tmpdir(), 'wm-gecko-'));
  try {
    const persona = loadOrCreatePersona('fox', root, { region: 'US' });
    const ua = geckoUserAgent(persona);
    assert.match(ua, /Firefox\/\d+/);
    const prefs = buildNonChromiumPrefs(persona);
    assert.equal(prefs['dom.webdriver.enabled'], false);
    assert.equal(prefs['media.peerconnection.enabled'], false);
    assert.equal(prefs['privacy.resistFingerprinting'], false);
    assert.equal(findNonChromiumExecutable('camoufox', '/nonexistent/camoufox'), undefined);
  } finally {
    removeDir(root);
  }
});

test('an ordinary Firefox that never answers is named, with the builds that can be driven; other errors stay as they are', () => {
  const told = geckoLaunchError(new errors.TimeoutError('browserType.launchPersistentContext: Timeout 45000ms exceeded.'), 'firefox', 'fox', '/usr/bin/firefox') as WaymarkError;
  assert.ok(told instanceof WaymarkError);
  assert.equal(told.code, 'USAGE');
  assert.match(told.message, /\/usr\/bin\/firefox opened but cannot be driven \(profile fox\)/);
  assert.match(String(told.data?.hint), /playwright-core install firefox/);
  const other = new Error('spawn EACCES');
  assert.equal(geckoLaunchError(other, 'firefox', 'fox', '/usr/bin/firefox'), other);
});

test('floating handoff pill renders engine/profile badges and dispatches open/resolve/cancel callbacks', () => {
  clearActivePill();
  assert.equal(getActiveToastState().active, false);

  let opened = 0;
  let resolved = 0;
  let cancelled = 0;
  const opts = {
    title: '资料助手',
    body: '请扫码登录示例站点',
    helpId: 'help-42',
    engine: 'chrome',
    profile: 'work-chrome',
    onOpen: () => { opened++; },
    onResolve: () => { resolved++; },
    onCancel: () => { cancelled++; }
  };
  setActivePill(opts);
  const state = getActiveToastState();
  assert.equal(state.active, true);
  assert.equal(state.engine, 'chrome');
  assert.equal(state.profile, 'work-chrome');
  assert.equal(state.hasResolve, true);
  assert.equal(state.hasCancel, true);

  const html = renderHandoffPillHtml(opts);
  assert.match(html, /chrome/);
  assert.match(html, /work-chrome/);
  for (const act of ['open', 'resolve', 'cancel', 'close']) assert.match(html, new RegExp(`data-act="${act}"`));
  assert.doesNotMatch(html, /<script/, 'the card needs no script, so none can run in it');
  assert.match(html, /default-src 'none'/);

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
