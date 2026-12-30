import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { eventually, waymarkHarness } from './fixtures/waymarkServer.js';
import { removeDir } from './fixtures/removeDir.js';

// What one screen, an agent or a program changes, every other open page hears of (src/http/changes.ts).
test('every act that changes what a page shows is told to all pages, through whichever door it came', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-changes-')), h = await waymarkHarness({ '/': '<title>x</title>' }, config => { config.taskDirectory = join(root, 'tasks'); });
  t.after(async () => { await h.close(); removeDir(root); });
  const stream = await fetch(h.waymark + '/api/events'), reader = stream.body!.getReader(), told: string[] = [];
  t.after(() => reader.cancel().catch(() => undefined));
  void (async () => { for (;;) { const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true })); if (done) return; for (const [, of] of new TextDecoder().decode(value).matchAll(/^event: changed\ndata: \{"of":"([\w-]+)"\}/gm)) told.push(of); } })();
  const tells = async (of: string, what: string, act: () => Promise<unknown>) => { told.length = 0; await act(); await eventually(() => told.includes(of), `"${of}" after ${what}`, 3000); };
  const ok = async (path: string, body: unknown) => { const { status, body: answer } = await h.api(path, body); assert.ok(status < 300, `${path}: ${JSON.stringify(answer)}`); return answer; };

  const plan = { name: 'Prices', url: `${h.base}/`, when: 'every day at 9:00', timezone: 'UTC' };
  let id = '';
  await tells('schedules', 'a new schedule', async () => { ({ id } = await ok('/api/schedules', plan)); });
  await tells('schedules', 'a pause', () => ok(`/api/schedules/${id}/enabled`, { enabled: false }));
  await tells('schedules', 'a look at why it failed', () => ok(`/api/schedules/${id}/seen`, {}));
  await tells('schedules', 'a delete', () => ok(`/api/schedules/${id}/remove`, {}));
  await tells('settings', 'another theme', () => ok('/api/settings', { theme: 'dark' }));
  await tells('settings', 'another safety mode', () => ok('/api/safety', { mode: 'off' }));
  await tells('automations', 'a script', async () => ok('/api/recipes/add', { draft: { ...await ok('/api/recipes/inspect', { file: 'hello.mjs', content: 'console.log("hello")' }), when: undefined } }));
  const agent = await h.agent('claude-code');
  await tells('schedules', 'a schedule of an agent', () => agent.call('schedules', { action: 'create', plan: { name: 'Stock', enabled: true, url: `${h.base}/`, time: '09:00', timezone: 'UTC', days: [1] } }));

  await tells('skills', 'a skill of an agent', () => agent.call('save_skill', { name: 'waymark-prices', description: 'Reads the prices', steps: ['Open the shop'] }));
  await tells('skills', 'the use of one', () => agent.call('mark_skill_run', { name: 'waymark-prices' }));

  // To read is no change: a page that reads again because of its own reading would never come to rest.
  await new Promise(done => setTimeout(done, 400));
  told.length = 0;
  for (const path of ['/api/schedules?preview=1', '/api/recipes', '/api/settings', '/api/schedules/tidy']) await h.api(path);
  await h.api('/api/schedules/when', { text: 'every day at 9:00', timezone: 'UTC' });
  await h.api('/api/recipes/inspect', { file: 'hello.mjs', content: '1' });
  await h.api('/api/schedules', { name: '' });
  assert.equal((await h.api('/api/network', { action: 'nodes' })).status, 200);
  await new Promise(done => setTimeout(done, 500));
  assert.deepEqual(told, []);
});

test('what somebody ran by hand is listed without the runs of schedules, by its name in the language of the page', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-by-hand-')), h = await waymarkHarness({ '/': '<title>x</title>' }, config => { config.taskDirectory = root; });
  t.after(async () => { await h.close(); removeDir(root); });
  const draft = (await h.api('/api/recipes/inspect', { file: 'hello.mjs', content: '// waymark name: Say hello\nconsole.log("hello")' })).body, { id } = (await h.api('/api/recipes/add', { draft: { ...draft, when: undefined } })).body;
  const runs = async (query = '') => (await h.api(`/api/recipes/runs?lang=en${query}`)).body.runs as { run: string; status: string; schedule?: string; recipe: { name: string } }[];
  const { run } = (await h.api(`/api/recipes/${id}/run`, {})).body;
  const plan = (await h.api(`/api/recipes/${id}/schedule`, { when: 'every day at 9:00', timezone: 'UTC' })).body;
  await eventually(async () => (await runs()).every(({ status }) => status !== 'running'), 'the end of the run');
  assert.equal((await h.api(`/api/schedules/${plan.id}/run`, {})).status, 200);
  await eventually(async () => { const all = await runs(); return all.length === 2 && all.every(({ status }) => status === 'succeeded'); }, 'both runs', 15_000);
  assert.deepEqual((await runs('&by=hand')).map(({ run, schedule, recipe }) => [run, schedule, recipe.name]), [[run, undefined, 'Say hello']]);
});
