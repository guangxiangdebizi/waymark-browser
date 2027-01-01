import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { AGENT_SETTINGS, PERSON_SETTINGS } from '../src/core/agentSettings.js';
import { accessServer } from './fixtures/accessServer.js';

/** An AI that asks the tool `instance` of a running Waymark. */
async function running(t: TestContext) {
  const s = await accessServer();
  t.after(() => s.close());
  const ask = async (args: Record<string, unknown>) => { const { error, value } = await s.call(undefined, 'instance', args); return { failed: error, said: value as Record<string, any> }; };
  return { s, ask, saved: () => JSON.parse(readFileSync(s.config.settingsFile, 'utf8')) as Record<string, any> };
}

test('an AI sees what it may set, with values and defaults, and where a person finds the rest', async t => {
  const { ask } = await running(t), { said } = await ask({ action: 'settings' });
  assert.deepEqual(said.settings.map(({ name }: { name: string }) => name), Object.keys(AGENT_SETTINGS));
  for (const { name, value, about } of said.settings) assert.ok(value !== undefined && about, `${name} has a value and says what it is`);
  assert.deepEqual(said.settings.find(({ name }: { name: string }) => name === 'schedules.pagesAtOnce').usual, 2);
  assert.ok(said.person.every(({ page, why }: { page: string; why: string }) => page.startsWith('#/') && why));
});

test('a change holds at once and after the next start, says what it was before, and can be taken back', async t => {
  const { s, ask, saved } = await running(t);
  const before = s.config.taskSettings.idleEndMinutes, { said } = await ask({ action: 'change', settings: { theme: 'dark', idleEndMinutes: 30, 'schedules.pagesAtOnce': 4 } });
  assert.deepEqual([said.changed.theme.to, said.changed.idleEndMinutes, said.changed['schedules.pagesAtOnce']], ['dark', { from: before, to: 30 }, { from: 2, to: 4 }]);
  assert.deepEqual([s.config.taskSettings.theme, s.config.schedules?.pagesAtOnce, saved().theme, saved().idleEndMinutes, saved().schedules], ['dark', 4, 'dark', 30, { pagesAtOnce: 4 }]);
  const back = await ask(said.undo);
  assert.equal(back.failed, false);
  assert.deepEqual([s.config.taskSettings.idleEndMinutes, s.config.schedules?.pagesAtOnce], [before, 2]);
  assert.ok(s.runtime.audit.list(20, event => event.action === 'settings.change').length === 2, 'both stand in the ledger');
});

test('what limits an AI, shows it to a person, signs in or deletes is refused with the page where a person finds it, and nothing of the call holds', async t => {
  const { s, ask } = await running(t);
  for (const { names, page } of PERSON_SETTINGS) for (const name of [names[0], `${names[0]}.more`]) {
    const { failed, said } = await ask({ action: 'change', settings: { theme: 'dark', [name]: false } });
    assert.deepEqual([failed, said.code, said.reason, said.page], [true, 'ACTION_DENIED', 'PERSONS_SETTING', page], name);
  }
  assert.notEqual(s.config.taskSettings.theme, 'dark');
  const own = new Set(Object.keys(AGENT_SETTINGS));
  assert.deepEqual(PERSON_SETTINGS.flatMap(({ names }) => names).filter(name => own.has(name)), []);
});

test('a name or a value that is none is refused in words, and nothing of the call holds', async t => {
  const { s, ask } = await running(t);
  for (const [settings, words] of [[{ colour: 'dark' }, /no setting colour/], [{ theme: 'dark', uiTimezone: 'Mars/Base' }, /Mars|time zone/i], [{ theme: 'dark', modulesAtOnce: 0 }, /modulesAtOnce/], [{}, /Say which settings/]] as const) {
    const { failed, said } = await ask({ action: 'change', settings });
    assert.ok(failed, JSON.stringify(settings));
    assert.match(said.error, words);
  }
  assert.notEqual(s.config.taskSettings.theme, 'dark');
});

test('every setting the console can save is either one an AI may set or named among those of a person', async t => {
  const { s } = await running(t), { body } = await s.send('/api/settings');
  const known = new Set([...Object.keys(AGENT_SETTINGS), ...PERSON_SETTINGS.flatMap(({ names }) => names)]);
  // What the answer has beside settings: what it was made of, and lists for the page.
  const beside = new Set(['configProtectedSites', 'ambientMouse', 'profiles', 'phoneModels', 'settingsProvenance', 'settingsFile', 'mode', 'defaults', 'defaultModulesAtOnce', 'systemTimezone', 'closeTabsOnEnd', 'kernelStatus']);
  const names = Object.entries(body).flatMap(([name, value]) => ['schedules', 'collecting'].includes(name) ? Object.keys(value as object).map(inner => `${name}.${inner}`) : [name]);
  assert.deepEqual(names.filter(name => !known.has(name) && !beside.has(name)), [], 'enter it in src/core/agentSettings.ts, or above when it is no setting');
});

test('how it is: version, work in progress, memory and what a restart would cut off; and the space on the disk', async t => {
  const { ask } = await running(t), { said } = await ask({ action: 'status' });
  assert.deepEqual([said.state, said.now.schedules, said.restartWouldCutOff], ['running', 0, []]);
  assert.ok(said.version && said.memory.totalMB > 0 && said.console.startsWith('http://127.0.0.1:'));
  const space = await ask({ action: 'space' });
  assert.equal(space.failed, false);
  assert.ok('counting' in space.said);
});
