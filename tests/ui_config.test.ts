import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { type ConsoleWidth, presetUiConfig, type UiPreset, UiConfigStore } from '../src/core/uiConfig.js';

/** A data folder with what an earlier release left there, and a start of Waymark on it. */
function folder(left?: object) {
  const data = mkdtempSync(join(tmpdir(), 'waymark-ui-config-'));
  if (left) writeFileSync(join(data, 'ui-config.json'), JSON.stringify(left));
  return () => new UiConfigStore(join(data, 'settings.json'));
}

test('whoever had chosen a page width keeps it, and everybody else gets the automatic one', () => {
  assert.equal(folder()().get().consoleWidth, 'auto');
  // 0.41 wrote every value there is as soon as somebody changed one, and "normal" came with two of the three styles.
  const wrote = (preset: UiPreset, consoleWidth: ConsoleWidth) => ({ ...presetUiConfig(preset), density: 'compact', consoleWidth });
  const cases: [UiPreset, ConsoleWidth, ConsoleWidth][] = [['standard', 'normal', 'auto'], ['simple', 'normal', 'auto'], ['standard', 'wide', 'wide'], ['pro', 'wide', 'wide'], ['pro', 'normal', 'normal']];
  for (const [preset, was, now] of cases) {
    const config = folder(wrote(preset, was))().get();
    assert.deepEqual([config.preset, config.density, config.consoleWidth], [preset, 'compact', now], `${preset}, ${was}`);
  }
});

test('a page width that is chosen now stays, whatever it is', () => {
  for (const width of ['normal', 'wide', 'auto'] as const) {
    const start = folder({ ...presetUiConfig('standard'), consoleWidth: 'normal' });
    start().update({ consoleWidth: width });
    start().update({ density: 'compact' });
    assert.equal(start().get().consoleWidth, width);
  }
});

test('a toolbar edit in 0.41 keeps choices that console cannot express (#419)', () => {
  for (const width of ['normal', 'wide', 'auto'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'waymark-ui-rollback-'));
    const start = () => new UiConfigStore(join(dir, 'settings.json'));
    const file = join(dir, 'ui-config.json'), extra = join(dir, 'ui-rollback.json');
    start().update({ guidance: 'never', modules: { assistant: false }, consoleWidth: width });
    writeFileSync(extra, '{'); // Interrupted companion: versioned preferences win and repair it.
    assert.equal(start().get().guidance, 'never');
    assert.equal(JSON.parse(readFileSync(extra, 'utf8')).assistant, false);
    const old = JSON.parse(readFileSync(file, 'utf8'));
    delete old.form; delete old.guidance; delete old.modules.assistant;
    old.toolbarActions = 'icons';
    if (width === 'auto') old.consoleWidth = 'normal';
    writeFileSync(file, JSON.stringify(old));
    const recovered = start().get();
    assert.deepEqual([recovered.toolbarActions, recovered.consoleWidth, recovered.guidance, recovered.modules.assistant], ['icons', width, 'never', false]);
    old.consoleWidth = width === 'wide' ? 'normal' : 'wide';
    writeFileSync(file, JSON.stringify(old));
    assert.equal(start().get().consoleWidth, old.consoleWidth, 'the width was explicitly changed while downgraded');
  }
});
