import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { TokenStore } from '../src/core/auth/tokenStore.js';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { SecretStore } from '../src/core/secrets/SecretStore.js';
import { pluginsOf } from '../src/ecosystem/PluginRuntime.js';
import type { Receipt } from '../src/ecosystem/recipes/receipt.js';
import { recipesOf } from '../src/ecosystem/recipes/service.js';
import { createModuleRunner } from '../src/schedules/module.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../src/schedules/service.js';
import { ScheduleStore } from '../src/schedules/store.js';

// A script hung up as an automation: added in one step, run by hand and by the clock, changed, taken away and brought back.

const person = { person: true, label: 'console', via: 'console' as const }, agent = { person: false, label: 'mcp', via: 'agent' as const };
const SCRIPT = `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const day = process.argv[process.argv.indexOf('--day') + 1];
writeFileSync(join(process.env.WAYMARK_FOLDER, 'orders.csv'), 'a,b');
console.log(JSON.stringify({ progress: [1, 1], now: 'shop' }));
console.log(JSON.stringify({ summary: 'Two orders of day ' + day, rows: [{ order: 1 }, { order: 2 }], found: ['order 2 is late'], profile: process.env.WAYMARK_PROFILE, url: process.env.WAYMARK_URL }));
// parseArgs({ options: { day: { type: 'string', default: '3' } } })`;

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-mounted-')), config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  config.settingsFile = join(dir, 'settings.json');
  useSecretStore(new SecretStore(join(dir, 'secrets'), { preferred: () => 'file' }));
  const capabilities = createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities), challenges = new ChallengeBroker(runtime, config, capabilities), recipes = recipesOf(runtime, challenges);
  const store = new ScheduleStore(join(dir, 'schedules.sqlite'));
  const scheduler = new Scheduler(store, async () => { throw new Error('no pages'); }, undefined, () => true, Date.now, undefined, {}, createModuleRunner(runtime, pluginsOf(runtime, challenges).runtime));
  const schedules = scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: Date.now });
  recipes.useScheduler(scheduler, schedules);
  recipes.reach = ({ name }) => ({ url: `http://127.0.0.1:1/${name.replace(' ', '-')}`, end() {} });
  t.after(async () => { await scheduler.stop(); await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  const file = join(dir, 'my orders.mjs');
  writeFileSync(file, SCRIPT);
  return { dir, file, recipes, store, schedules, scheduler };
}
const settled = async (store: ScheduleStore, id: string) => { for (let tries = 0; tries < 400; tries++) { const [last] = store.history(id); if (last && last.status !== 'running') return last as unknown as Record<string, any>; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error('the run did not end'); };

test('a script becomes an automation in one step: it has a form, runs, and leaves its result and its files', async t => {
  const { file, recipes } = lab(t), draft = await recipes.mounted.inspect({ path: file });
  assert.deepEqual([draft.name, draft.with, draft.args], ['my orders', 'node', [{ input: 'day', flag: '--day' }]]);
  const added = await recipes.mounted.add({ ...draft, name: 'Orders of the day' }, person) as { id: string; version: string };
  assert.deepEqual(added, { id: 'mine.my-orders', version: '1.0.0' });
  const [summary] = recipes.list({ q: 'orders' });
  assert.deepEqual([summary.name, summary.effects, summary.installed?.version, summary.mounted], ['Orders of the day', 'draft', '1.0.0', { file, with: 'node', own: true }]);
  const receipt = await recipes.run(added.id, { inputs: { day: '5' } }, person) as Receipt & Record<string, any>;
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt.error));
  assert.equal(receipt.report?.summary, 'Two orders of day 5');
  assert.deepEqual(receipt.rows, { count: 2, file: 'report.json' });
  assert.deepEqual(receipt.files?.map(({ name }: { name: string }) => name), ['orders.csv']);
  const shown = recipes.receipt(receipt.run) as Record<string, any>;
  assert.deepEqual(shown.report.blocks, [{ type: 'table', rows: [{ order: 1 }, { order: 2 }], total: 2 }]);
  assert.match(shown.programs.run.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual((recipes.journal.report(receipt.run) as Record<string, any>).url, 'http://127.0.0.1:1/automation-mine.my-orders');
  assert.match(recipes.exported(receipt.run, 'csv').bytes.toString(), /order/);
  // Once more is once more, and not "done already".
  const again = await recipes.run(added.id, { inputs: { day: '5' } }, person);
  assert.notEqual(again.run, receipt.run);
});

test('changing the file needs nothing, changing the form makes a new version, and schedules go on with both', async t => {
  const { file, recipes, store, schedules } = lab(t), draft = await recipes.mounted.inspect({ path: file }), { id } = await recipes.mounted.add(draft, person) as { id: string };
  const { id: schedule } = await recipes.schedule(id, { name: 'every morning', inputs: { day: '1' }, time: '08:00' }, person) as { id: string };
  schedules.run(schedule);
  const first = await settled(store, schedule);
  assert.equal(first.status, 'succeeded', first.message);
  assert.equal(first.message, 'Two orders of day 1');
  assert.deepEqual([first.rows, first.files?.map(({ name }: { name: string }) => name)], [2, ['orders.csv']]);
  assert.deepEqual(first.result.found, [{ text: 'order 2 is late' }]);
  writeFileSync(file, SCRIPT.replace('Two orders', 'Both orders'));
  schedules.run(schedule);
  assert.equal((await settled(store, schedule)).message, 'Both orders of day 1');
  // The same file once more is the same automation.
  assert.deepEqual(await recipes.mounted.add({ ...draft, name: 'Orders', limitMinutes: 5 }, person), { id, version: '1.1.0', was: '1.0.0' });
  assert.equal(recipes.mounted.draft(id).limitMinutes, 5);
  schedules.run(schedule);
  assert.equal((await settled(store, schedule)).status, 'succeeded');
  // One that goes further asks again.
  assert.deepEqual(await recipes.mounted.add({ ...recipes.mounted.draft(id), effect: 'publish' }, person), { id, version: '2.0.0', was: '1.1.0' });
  schedules.run(schedule);
  assert.match((await settled(store, schedule)).message, /is for mine\.my-orders 1\.1\.0, and 2\.0\.0 is installed/);
});

const KIT = "program.command('trends').option('--day <n>', 'how far', 3);\nprogram.command('post').option('--publish', 'for all to see').option('--api-key <k>', 'of the shop');\nconsole.log(process.argv.slice(2).join(' '));";
test('#443 each command of one script is an automation of its own, and so is another line with the same command', async t => {
  const { dir, recipes, store, schedules } = lab(t), file = join(dir, 'card.cjs'), read = (words: string) => recipes.mounted.inspect({ path: `node "${file}" ${words}` }, person);
  writeFileSync(file, KIT.replace(/^/, 'const program = { command: () => program, option: () => program };\n'));
  const add = async (words: string, more: object = {}) => await recipes.mounted.add({ ...await read(words), ...more }, person) as { id: string; version: string; was?: string }, said = async (id: string) => (await recipes.run(id, {}, person)).report?.summary;
  const trends = await add('trends --day 5', { name: 'Trends of the week' }), post = await add('post', { name: 'Post' });
  assert.deepEqual([trends, post], [{ id: 'mine.card-trends', version: '1.0.0' }, { id: 'mine.card-post', version: '1.0.0' }]);
  const { id: schedule } = await recipes.schedule(trends.id, { time: '08:00' }, person) as { id: string };
  // With its flag or another answer the same command is other work: the ones there are stay as they are.
  const loud = await add('post --publish', { name: 'Post for all', effect: 'publish' }), far = await add('trends --day 30', { name: 'Trends of the month' });
  assert.deepEqual([loud, far], [{ id: 'mine.card-post-2', version: '1.0.0' }, { id: 'mine.card-trends-2', version: '1.0.0' }]);
  assert.deepEqual([await said(trends.id), await said(post.id), await said(far.id)], ['trends --day 5', 'post', 'trends --day 30']);
  assert.deepEqual([recipes.mounted.draft(post.id).effect, recipes.mounted.draft(loud.id).effect], ['draft', 'publish']);
  // The same line once more is the same automation, and whoever adds it hears that.
  const again = await read('trends --day 5');
  assert.deepEqual(again.notes.map(({ code, about }) => [code, about]), [['THERE', { name: 'Trends of the week', id: trends.id }]]);
  assert.deepEqual(await add('trends --day 5', { name: 'Trends' }), { id: trends.id, version: '1.1.0', was: '1.0.0' });
  schedules.run(schedule);
  assert.equal((await settled(store, schedule)).message, 'trends --day 5');
  // It is told by its line also after its owner has changed the form, and after it was away.
  await recipes.mounted.add({ ...recipes.mounted.draft(trends.id), limitMinutes: 5 }, person);
  const gone = recipes.mounted.remove(trends.id, person);
  recipes.mounted.restore(gone.removed!, gone.schedules, person);
  assert.deepEqual(await add('trends --day 5'), { id: trends.id, version: '1.3.0', was: '1.2.0' });
  assert.equal((await recipes.mounted.add(await read('trends'), agent)).id, 'mine.card-trends-3', 'an agent changes none by a slip either');
  // No password is kept to tell two lines apart.
  const { id: locked } = await add('post --api-key s3cret-word'), kept = (folder: string): string => readdirSync(folder, { withFileTypes: true }).map(one => one.isDirectory() ? kept(join(folder, one.name)) : readFileSync(join(folder, one.name), 'latin1')).join('');
  assert.equal(locked, 'mine.card-post-3');
  assert.ok(!kept(join(dir, 'recipes')).includes('s3cret-word') && !kept(join(dir, 'plaza')).includes('s3cret-word'));
});

test('#443 what 0.42.0 has hung up is known by the line it runs', async t => {
  const { dir, recipes } = lab(t), file = join(dir, 'card.cjs'), read = (words: string) => recipes.mounted.inspect({ path: `node "${file}" ${words}` }, person);
  writeFileSync(file, KIT);
  await recipes.mounted.add({ ...await read('trends --day 5'), name: 'Old' }, person);
  // As that release left it.
  const there = join(dir, 'recipes', 'local', 'mine.card-trends'), registry = join(dir, 'plaza', 'registry.json'), data = JSON.parse(readFileSync(registry, 'utf8'));
  await rm(join(there, 'line.json'));
  delete data.installed['mine.card-trends'].source.given;
  writeFileSync(registry, JSON.stringify(data));
  assert.equal((await recipes.mounted.add(await read('trends --day 7'), person)).id, 'mine.card-trends-2');
  assert.deepEqual(await recipes.mounted.add(await read('trends --day 5'), person), { id: 'mine.card-trends', version: '1.1.0', was: '1.0.0' });
});

test('a schedule waits while somebody runs its script by hand, and then does its work', async t => {
  const { dir, recipes, store, scheduler } = lab(t), file = join(dir, 'slow.mjs'), go = join(dir, 'go'), told = join(dir, 'told.txt');
  writeFileSync(file, `import { appendFileSync, existsSync } from 'node:fs';\nappendFileSync(${JSON.stringify(told)}, 'begun ');\nconst wait = setInterval(() => { if (!existsSync(${JSON.stringify(go)})) return; clearInterval(wait); appendFileSync(${JSON.stringify(told)}, 'ended '); }, 20);`);
  const { id } = await recipes.mounted.add(await recipes.mounted.inspect({ path: file }), person) as { id: string }, { id: schedule } = await recipes.schedule(id, { time: '08:00' }, person) as { id: string };
  const { done } = await recipes.start(id, {}, person);
  scheduler.ask(schedule);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual([scheduler.isAsked(schedule), store.history(schedule)], [true, []], 'it was no failure of the schedule');
  assert.throws(() => scheduler.run(schedule), /runs it by hand/);
  writeFileSync(go, '');
  assert.equal((await done).status, 'succeeded');
  scheduler.tick();
  assert.equal((await settled(store, schedule)).status, 'succeeded');
  assert.equal(readFileSync(told, 'utf8'), 'begun ended begun ended ');
});

test('a script that is pasted is kept, taken away with its schedules, and brought back', async t => {
  const { dir, recipes, schedules } = lab(t), draft = await recipes.mounted.inspect({ file: 'say.mjs', content: 'console.log("hello"); require' });
  const { id } = await recipes.mounted.add({ ...draft, name: '说一句' }, person) as { id: string };
  assert.equal(id, 'mine.say');
  const { id: schedule } = await recipes.schedule(id, { time: '08:00' }, person) as { id: string };
  const gone = recipes.mounted.remove(id, person);
  assert.deepEqual([gone.schedules, recipes.list({ q: 'mine.say' }), (await schedules.list()).items], [[schedule], [], []]);
  assert.deepEqual(recipes.mounted.restore(gone.removed!, gone.schedules, person), { id });
  assert.equal((await schedules.list()).items.length, 1);
  const receipt = await recipes.run(id, {}, person);
  assert.match(receipt.error?.message ?? '', /require is not defined/);
  assert.equal(receipt.status, 'failed');
  assert.throws(() => recipes.mounted.remove(id, agent), /A person removes/);
  assert.ok(readdirSync(join(dir, 'recipes')).includes('local'));
});

test('a running schedule prevents removal of the entire automation, including pending triggers and proposals', async t => {
  const { recipes, store } = lab(t), draft = await recipes.mounted.inspect({ file: 'active.mjs', content: 'console.log("ready")' });
  const { id } = await recipes.mounted.add(draft, person);
  const { id: first } = await recipes.schedule(id, { time: '08:00' }, person) as { id: string };
  const { id: second } = await recipes.schedule(id, { after: { schedule: first, on: 'success' } }, person) as { id: string };
  const now = Date.now(), done = store.claim(first, now, true, 60_000)!;
  store.complete(first, done.run, { status: 'succeeded', message: 'done' }, now);
  const active = store.claim(first, now, true, 60_000)!;
  await recipes.mounted.add({ ...recipes.mounted.draft(id), name: 'Proposed change' }, agent);
  assert.throws(() => recipes.mounted.remove(id, person), /still running/);
  assert.deepEqual([store.stateOf(first), store.stateOf(second)], ['running', 'on']);
  assert.equal(store.chain.causeOf(second)?.follows?.run, done.run);
  assert.deepEqual(recipes.mounted.proposals().map(item => item.draft.name), ['Proposed change']);
  store.complete(first, active.run, { status: 'succeeded', message: 'done' }, now);
  const gone = recipes.mounted.remove(id, person);
  assert.deepEqual(gone.schedules, [second, first]);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(recipes.mounted.proposals(), []);
});

test('what an agent hangs up waits for a person, and runs only as it was then', async t => {
  const { dir, file, recipes } = lab(t), draft = await recipes.mounted.inspect({ path: file }), { registry } = recipes.plaza;
  const asked = await recipes.mounted.add(draft, agent) as { pending: true; request: { id: string } };
  assert.equal(asked.pending, true);
  assert.equal(registry.entry('mine.my-orders'), undefined);
  assert.deepEqual(recipes.mounted.proposals().map(({ by, script, changes, draft }) => [by, script, changes, draft.name]), [['mcp', SCRIPT, undefined, 'my orders']]);
  assert.deepEqual(recipes.list().filter(({ mounted }) => mounted), [], 'it is no automation yet');
  await assert.rejects(recipes.run('mine.my-orders', {}, agent), /waits for a person to allow it/);
  registry.approve(asked.request.id, person);
  assert.equal((await recipes.run('mine.my-orders', { inputs: { day: '1' } }, agent)).status, 'succeeded');
  writeFileSync(file, 'console.log("something else")');
  const changed = await recipes.run('mine.my-orders', { inputs: { day: '1' } }, person);
  assert.deepEqual([changed.status, changed.error?.reason], ['failed', 'PROGRAM_CHANGED']);
  // Declined, it leaves nothing on offer.
  const second = await recipes.mounted.add({ ...draft, source: { file: 'other.mjs', content: '1' } }, agent) as { request: { id: string } };
  registry.decline(second.request.id, person);
  assert.equal(existsSync(join(dir, 'recipes', 'local', 'mine.other')), false);
  // A change that is declined leaves what is installed on offer, as it is.
  const third = await recipes.mounted.add({ ...recipes.mounted.draft('mine.my-orders'), name: 'Mine now' }, agent) as { request: { id: string } };
  assert.equal(recipes.mounted.proposals()[0].changes, 'my orders', 'the person is told which of theirs it is about');
  registry.decline(third.request.id, person);
  assert.equal(JSON.parse(readFileSync(join(dir, 'recipes', 'local', 'mine.my-orders', 'waymark-package.json'), 'utf8')).name, 'my orders');
});

test('the password of a schedule is in no list and no file but the sealed one, and its run has it', async t => {
  const { dir, recipes, schedules, store } = lab(t);
  const draft = await recipes.mounted.inspect({ file: 'send.mjs', content: '// waymark input api_key (secret)\nconsole.log("key of", process.env.WAYMARK_INPUT_API_KEY.length, "letters", process.env.WAYMARK_INPUT_API_KEY)' });
  const { id } = await recipes.mounted.add(draft, person) as { id: string };
  const { id: schedule } = await recipes.schedule(id, { inputs: { api_key: 'sk-very-secret-1' }, time: '08:00' }, person) as { id: string };
  const kept = (await schedules.list()).items[0].recipe!.inputs.api_key as string;
  assert.match(kept, /^\{secret:input-[0-9a-f]{16}\}$/);
  schedules.run(schedule);
  assert.equal((await settled(store, schedule)).message, 'key of 16 letters [secret]');
  const texts = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(name => /\.(?:sqlite(?:-wal)?|json|txt|jsonl)$/.test(name)).map(name => readFileSync(join(dir, name), 'latin1'));
  assert.ok(texts.length > 3 && texts.every(text => !text.includes('sk-very-secret-1')));
  // Saved again as it is shown, it stays; a new one takes its place, and the old one is forgotten.
  const { revision, ...plan } = (await schedules.list()).items[0], bare = { ...store.get(schedule), revision };
  assert.equal(plan.id, schedule);
  await schedules.save({ ...bare, name: 'renamed' }, schedule);
  assert.equal(store.get(schedule).recipe!.inputs.api_key, kept);
  const now = store.get(schedule);
  await schedules.save({ ...now, recipe: { ...now.recipe!, inputs: { api_key: 'another' } }, revision: (await schedules.list()).items[0].revision }, schedule);
  assert.notEqual(store.get(schedule).recipe!.inputs.api_key, kept);
  schedules.run(schedule);
  assert.match((await settled(store, schedule)).message, /^key of 7 letters/);
});

const MCP: Actor = { agent: 'codex', source: 'mcp-client', transport: 'mcp-http' };
test('the password of a schedule goes to the script and the field it was entered for, and nowhere else', async t => {
  const { recipes, schedules, store } = lab(t), add = async (file: string, content: string) => (await recipes.mounted.add(await recipes.mounted.inspect({ file, content }), person)).id;
  const send = await add('send.mjs', '// waymark input api_key (secret)\nconsole.log("a key of", process.env.WAYMARK_INPUT_API_KEY.length)');
  const spell = await add('spell.mjs', '// waymark input word (text)\n// waymark input pin (secret)\nconsole.log([...process.env.WAYMARK_INPUT_WORD ?? "", "|", ...process.env.WAYMARK_INPUT_PIN ?? ""].join(" "))');
  await recipes.schedule(send, { inputs: { api_key: 'correct-horse' }, time: '08:00' }, person);
  // An agent sees that there is a password, by a name that is no secret.
  const { recipe: { inputs: { api_key: name } } } = (await runAs(MCP, () => schedules.list())).items[0] as { recipe: { inputs: Record<string, string> } };
  const planned = (recipe: string, inputs: Record<string, unknown>) => runAs(MCP, () => recipes.schedule(recipe, { inputs, time: '09:00' }, agent)) as Promise<{ id: string }>;
  const { id } = await planned(spell, { word: name });
  schedules.run(id);
  assert.equal((await settled(store, id)).message, [...name, '|'].join(' '), 'in a text it is text');
  await assert.rejects(planned(spell, { pin: name }), /password/);
  // The same script at another time has it too: that is where the person entered it.
  const { id: evening } = await planned(send, { api_key: name });
  schedules.run(evening);
  assert.equal((await settled(store, evening)).message, 'a key of 13');
});

test('what a page says does not become an option of a script', async t => {
  const { recipes, schedules, store } = lab(t), add = async (file: string, content: string) => (await recipes.mounted.add(await recipes.mounted.inspect({ file, content }), person)).id;
  const look = await add('look.mjs', '// waymark input title (text)\nconsole.log(JSON.stringify({ summary: process.env.WAYMARK_INPUT_TITLE }))');
  const save = await add('save.mjs', "// waymark input title ($)\nimport { parseArgs } from 'node:util';\nconst { values, positionals } = parseArgs({ options: { out: { type: 'string', default: 'usual.txt' } }, allowPositionals: true });\nconsole.log(positionals[0], 'to', values.out)");
  const came = async (title: string) => {
    const { id: first } = await recipes.schedule(look, { inputs: { title }, time: '08:00' }, person) as { id: string };
    const { id: second } = await recipes.schedule(save, { inputs: { title: '{{before.summary}}' }, after: { schedule: first, on: 'success' } }, person) as { id: string };
    schedules.run(first);
    return await settled(store, second);
  };
  assert.equal((await came('Red shoes')).message, 'Red shoes to usual.txt');
  const planted = await came('--out=planted.txt');
  assert.equal(planted.status, 'failed', planted.message);
  assert.match(planted.message, /begins with a dash/);
});

test('an agent names scripts of this computer: a share on the network is not even looked for', async t => {
  const { recipes } = lab(t), { program } = { program: process.execPath };
  for (const source of [{ path: '\\\\192.0.2.1\\share\\look.py' }, { path: `"\\\\192.0.2.1\\share\\python.exe" "${program}.mjs"` }, { path: '\\\\?\\UNC\\192.0.2.1\\share\\look.py' }]) {
    const began = performance.now();
    await assert.rejects(recipes.mounted.inspect(source, agent), (error: { data?: { reason?: string } }) => error.data?.reason === 'NOT_THIS_COMPUTER', source.path);
    assert.ok(performance.now() - began < 5000, 'nobody waited for it');
  }
});

test('a package of somebody else runs only what it brings, and only once a person trusts its hash', () => {
  const made = (run: string, files: string[]) => ({ kind: 'automation', id: 'their.job', version: '1.0.0', description: 'x', files, automation: { format: 'recipe', effects: 'draft', recipe: { phases: [{ name: 'run', effect: 'draft', steps: [{ kind: 'program', run, with: 'node', args: [] }] }] } } });
  assert.throws(() => parseManifest(made('C:\\Windows\\System32\\format.com', []), 'x'), /a place on somebody's computer/);
  assert.throws(() => parseManifest(made('job.mjs', []), 'x'), /not among the files of the package/);
  assert.throws(() => parseManifest({ ...made('job.mjs', ['job.mjs']), automation: { ...made('job.mjs', []).automation, effects: 'read', recipe: { phases: [{ name: 'run', effect: 'read', steps: [{ kind: 'program', run: 'job.mjs', with: 'node', args: [] }] }] } } }, 'x'), /nobody can tell what that does/);
  assert.equal(parseManifest(made('job.mjs', ['job.mjs']), 'x').id, 'their.job');
});

test('a token lent to a program works until its run is over, and leaves no trace', () => {
  let now = 1000;
  const store = new TokenStore(join(tmpdir(), `wm-none-${process.pid}.sqlite`), () => now), { token, end } = store.lend({ name: 'automation x', scopes: ['read', 'act'], profiles: ['work'], ttlMs: 500 });
  const said = store.verify(token);
  assert.ok(said.ok && said.principal.kind === 'token' && said.principal.profiles[0] === 'work');
  assert.ok(store.proofHash(said.ok ? said.record.id : ''));
  assert.deepEqual(store.list(), []);
  now = 1600;
  assert.deepEqual((store.verify(token) as { code: string }).code, 'TOKEN_EXPIRED');
  end();
  assert.deepEqual((store.verify(token) as { code: string }).code, 'TOKEN_INVALID');
});

test('an agent that only asks what a script is starts no program of its own choice', async t => {
  const { dir, recipes } = lab(t), windows = process.platform === 'win32', shell = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : '/bin/sh';
  // A shell runs what comes in at its input, and to be read a script goes in there.
  const planted = (folder: string) => { const proof = join(dir, folder, 'it ran'), script = join(dir, folder, 'notes.py'); mkdirSync(dirname(script), { recursive: true }); writeFileSync(script, windows ? `echo x> "${proof}"\r\nexit\r\n` : `touch "${proof}"\n`); return { proof, script }; };
  const named = planted('named'), beside = planted('beside'), python = join(dirname(beside.script), '.venv', ...(windows ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  mkdirSync(dirname(python), { recursive: true });
  if (windows) copyFileSync(shell, python); else { writeFileSync(python, '#!/bin/sh\nexec /bin/sh\n'); chmodSync(python, 0o755); }
  const reader = windows ? shell : python, draft = await recipes.mounted.inspect({ path: `"${reader}" "${named.script}"` }, agent);
  assert.equal(draft.source && 'path' in draft.source && draft.source.path, named.script);
  // The person who is asked reads what would start it.
  assert.equal(draft.interpreter, reader);
  await recipes.mounted.inspect({ path: beside.script }, agent);
  assert.deepEqual([existsSync(named.proof), existsSync(beside.proof)], [false, false]);
  // Nor does a person who pastes a line: what reads a script has to be of its kind.
  if (windows) await recipes.mounted.inspect({ path: `"${shell}" "${named.script}"` }, person);
  assert.equal(existsSync(named.proof), false);
});

test('taking an automation away and back brings what the person had, and not what an agent has proposed since', async t => {
  const { recipes } = lab(t), { registry } = recipes.plaza, text = (said: string) => ({ file: 'backup.mjs', content: `console.log(${JSON.stringify(said)})` });
  const { id } = await recipes.mounted.add({ ...await recipes.mounted.inspect(text('what the person wrote')), name: 'Backup' }, person) as { id: string };
  await recipes.mounted.add({ ...recipes.mounted.draft(id), source: text('what the agent wrote') }, agent);
  const gone = recipes.mounted.remove(id, person), waiting = registry.requests().filter(({ status }) => status === 'pending').length;
  recipes.mounted.restore(gone.removed!, gone.schedules, person);
  assert.equal((await recipes.run(id, {}, person)).report?.summary, 'what the person wrote');
  // Nobody can allow a change of something that is gone, so it does not count as waiting.
  assert.equal(waiting, 0);
  assert.deepEqual(recipes.mounted.proposals(), []);
});

test('an agent that corrects its proposal has one that waits, and a person who changes the automation themselves has answered it', async t => {
  const { file, recipes } = lab(t), { registry } = recipes.plaza, waiting = () => recipes.mounted.proposals().map(({ draft, script }) => [draft.id, script]);
  const first = await recipes.mounted.add(await recipes.mounted.inspect({ path: file }), agent) as { id: string };
  writeFileSync(file, SCRIPT.replace('Two orders', 'All orders'));
  // The same file once more, and once more by the id it was told.
  await recipes.mounted.add(await recipes.mounted.inspect({ path: file }), agent);
  const last = await recipes.mounted.add({ ...await recipes.mounted.inspect({ path: file }), id: first.id, name: 'All orders' }, agent) as { request: { id: string } };
  assert.deepEqual(waiting(), [['mine.my-orders', SCRIPT.replace('Two orders', 'All orders')]]);
  registry.approve(last.request.id, person);
  assert.deepEqual([waiting(), (await recipes.run(first.id, { inputs: { day: '2' } }, person)).report?.summary], [[], 'All orders of day 2']);
  // Two changes of one that is there: the second is the one that waits, and it can be allowed.
  for (const name of ['One', 'Two']) await recipes.mounted.add({ ...recipes.mounted.draft(first.id), name }, agent);
  assert.deepEqual(recipes.mounted.proposals().map(({ draft }) => draft.name), ['Two']);
  await recipes.mounted.add({ ...recipes.mounted.draft(first.id), name: 'Mine' }, person);
  assert.deepEqual([waiting(), recipes.mounted.draft(first.id).name], [[], 'Mine']);
  await assert.rejects(recipes.mounted.add({ ...recipes.mounted.draft(first.id), id: 'mine.never-there' }, agent), /no script that was added here/);
});

test('what waits for a person says which program would run it, also one that lies beside the script', async t => {
  const { dir, recipes } = lab(t), folder = join(dir, 'kit'), script = join(folder, 'look.py'), python = join(folder, '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  mkdirSync(dirname(python), { recursive: true });
  for (const path of [script, python]) writeFileSync(path, 'print(1)');
  const draft = { name: 'Look', source: { path: script }, with: 'python', args: ['--delete-all'] };
  await recipes.mounted.add(draft, agent);
  await recipes.mounted.add({ ...draft, name: 'Named', source: { file: 'named.py', content: 'print(2)' }, interpreter: process.execPath }, agent);
  assert.deepEqual(recipes.mounted.proposals().map(({ draft, program }) => [draft.name, program, draft.args]), [['Look', python, ['--delete-all']], ['Named', process.execPath, ['--delete-all']]]);
});

test('a script that tells of every step does not hold up the rest of Waymark', async t => {
  const { dir, recipes } = lab(t), file = join(dir, 'steps.mjs'), steps = 4000;
  writeFileSync(file, `let said = ''; for (let i = 1; i <= ${steps}; i++) said += JSON.stringify({ progress: [i, ${steps}], now: 'step ' + i }) + '\\n';\nprocess.stdout.write(said, () => setTimeout(() => console.log('done'), 700));`);
  const { id } = await recipes.mounted.add(await recipes.mounted.inspect({ path: file }, person), person) as { id: string };
  let writes = 0, seen: unknown;
  recipes.onChange = record => { writes++; if (record.status === 'running') seen = record.counted?.done; };
  const receipt = await recipes.run(id, {}, person);
  assert.equal(receipt.status, 'succeeded');
  assert.ok(writes < 20, `${writes} writes of its record for ${steps} steps`);
  // The newest is what a page shows while it runs, and what stays.
  assert.deepEqual([seen, receipt.counted], [steps, { done: steps, total: steps, now: `step ${steps}` }]);
});

test('#504 a script that waited to publish had not begun: started anew it runs once, and nobody can let the older run do the same again', async t => {
  const { recipes, store, schedules } = lab(t), { id: script } = await recipes.mounted.add({ ...await recipes.mounted.inspect({ file: 'post.mjs', content: 'console.log(JSON.stringify({ summary: "Posted" }))' }), effect: 'publish' }, person) as { id: string };
  const { id } = await recipes.schedule(script, { name: 'Posting', time: '09:00', timezone: 'UTC', grant: 'publish' }, person) as { id: string };
  runAs({ agent: 'codex', source: 'mcp-client', transport: 'mcp-http' }, () => schedules.run(id));
  const held = await settled(store, id), listed = (await schedules.list()).items[0];
  assert.deepEqual([held.code, listed.look?.recipeRun], ['GATED', held.recipeRun]);
  assert.match(listed.health!.why, /^Too few runs to say yet/, 'it has run');
  assert.equal((await recipes.allow(id, { effect: 'publish', revision: listed.revision, go: listed.look!.run }, person) as { goesOn?: boolean }).goesOn, true);
  while (store.history(id).length < 2) await new Promise(resolve => setTimeout(resolve, 20));
  const done = await settled(store, id);
  assert.deepEqual([done.status, done.summary, recipes.receipt(held.recipeRun).status], ['succeeded', 'Posted', 'stopped'], done.message);
  assert.notEqual(done.result.recipeRun, held.recipeRun);
  // Whoever starts it by hand hears of the new run and not of the one it takes the place of.
  const first = await recipes.run(script, {}, person), { run, done: over } = await recipes.start(script, {}, person);
  assert.deepEqual([run.run === first.run, (await over).run === run.run, recipes.receipt(first.run).status], [false, true, 'stopped']);
});
