import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detectSystemLanguage, loadConfig, resolveChallengePython } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

test('detectSystemLanguage follows WAYMARK_LANG, POSIX env, and Intl locale', () => {
  assert.equal(detectSystemLanguage({ WAYMARK_LANG: 'zh-CN' }, 'en-US'), 'zh-CN');
  assert.equal(detectSystemLanguage({ LANG: 'ja_JP.UTF-8' }, 'en-US'), 'ja');
  assert.equal(detectSystemLanguage({ LANG: 'C.UTF-8' }, 'zh-CN'), 'zh-CN');
  assert.equal(detectSystemLanguage({}, 'zh-Hans-CN'), 'zh-CN');
  assert.equal(detectSystemLanguage({}, 'fr-FR'), 'fr');
  assert.equal(detectSystemLanguage({}, 'ar-SA'), 'en');
});

test('resolveChallengePython discovers WAYMARK_HOME and sibling venv when app .venv is absent', () => {
  const homeVenv = join('/fakehome', '.waymark', 'venv', 'bin', 'python');
  const foundHome = resolveChallengePython('./.venv/Scripts/python.exe', {
    envMap: {},
    cwd: '/app',
    homeDir: '/fakehome',
    platform: 'linux',
    exists: p => p === homeVenv,
  });
  assert.equal(foundHome, homeVenv);

  const customHome = '/custom-wm';
  const winVenv = join(customHome, 'venv', 'Scripts', 'python.exe');
  const foundCustom = resolveChallengePython('./.venv/Scripts/python.exe', {
    envMap: { WAYMARK_HOME: customHome },
    cwd: '/app',
    homeDir: '/fakehome',
    platform: 'win32',
    exists: p => p === winVenv,
  });
  assert.equal(foundCustom, winVenv);

  const envOverride = resolveChallengePython('./.venv/Scripts/python.exe', {
    envMap: { WAYMARK_PYTHON: '/explicit/python' },
    cwd: '/app',
    exists: () => false,
  });
  assert.equal(envOverride, '/explicit/python');

  const pointerPath = join('/custom-wm', 'python-path');
  const pointedPy = '/remembered/venv/bin/python';
  assert.equal(resolveChallengePython('./.venv/bin/python', {
    envMap: { WAYMARK_HOME: '/custom-wm' },
    cwd: '/app',
    homeDir: '/fakehome',
    platform: 'linux',
    exists: p => p === pointerPath || p === pointedPy,
    readText: () => `${pointedPy}\n`,
  }), pointedPy);

  const pipxWin = join('C:\\Users\\demo', 'pipx', 'venvs', 'waymark-browser', 'Scripts', 'python.exe');
  assert.equal(resolveChallengePython('./.venv/Scripts/python.exe', {
    envMap: {},
    cwd: 'C:\\waymark',
    homeDir: 'C:\\Users\\demo',
    platform: 'win32',
    exists: p => p === pipxWin,
  }), pipxWin);

  const plainVenv = join('/fakehome', '.waymark', 'venv', 'Scripts', 'python.exe');
  const ocrVenv = join('/fakehome', 'pipx', 'venvs', 'waymark-browser', 'Scripts', 'python.exe');
  assert.equal(resolveChallengePython('./.venv/Scripts/python.exe', {
    envMap: {},
    cwd: '/app',
    homeDir: '/fakehome',
    platform: 'win32',
    exists: p => p === plainVenv || p === ocrVenv,
    hasDdddocr: p => p === ocrVenv,
  }), ocrVenv);
});

test('loadConfig applies nested taskSettings, preserves network across settings layers, and enables all core defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-defaults-'));
  try {
    const form = join(dir, 'electron.json');
    const settings = join(dir, 'electron-settings.json');
    writeFileSync(form, JSON.stringify({ settingsFile: settings }));
    writeFileSync(settings, JSON.stringify({
      taskSettings: { lockInputWhileWorking: false, notifyWhenStuck: true },
      network: { subscriptions: ['https://example.com/sub'], refreshMinutes: 30, failover: 'same-region', checkEgress: true },
    }));
    const prevLang = process.env.WAYMARK_LANG;
    process.env.WAYMARK_LANG = 'zh-CN';
    try {
      const cfg = loadConfig('desktop', { form, local: join(dir, 'none.json'), quiet: true });
      assert.equal(cfg.uiLanguage, 'zh-CN');
      assert.equal(cfg.capabilities.challengeOcr, 'challenge.ocr.ddddocr');
      assert.equal(cfg.challenge.autoSubmit, true);
      assert.equal(cfg.browser.allowPageScripts, true);
      assert.equal(cfg.browser.ambientMouse.enabled, true);
      assert.equal(cfg.audit.captureScreenshots, true);
      assert.equal(cfg.taskSettings?.lockInputWhileWorking, false);
      assert.equal(cfg.network?.subscriptions[0], 'https://example.com/sub');
    } finally {
      if (prevLang === undefined) delete process.env.WAYMARK_LANG;
      else process.env.WAYMARK_LANG = prevLang;
    }
  } finally {
    removeDir(dir);
  }
});
