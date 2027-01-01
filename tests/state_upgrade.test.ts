import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { lostBetween, statePlaces, takeInventory } from '../src/core/state/inventory.js';
import { covers, STATE_REGISTRY, type StateEntry } from '../src/core/state/registry.js';
import { lastCopy, prepareState, STATE_FILE, undoUpgrade, type StateManifest } from '../src/core/state/upgrade.js';
import { removeDir } from './fixtures/removeDir.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

function put(file: string, content: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}
function table(file: string, sql: string) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(sql); db.close();
}

/** The data folder as 0.30 leaves it. */
function data030(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-state-'));
  t.after(() => removeDir(root));
  const data = join(root, 'data'), profile = join(data, 'profile');
  put(join(data, 'settings.json'), { profiles: { shop: {}, us: { proxy: 'pool:region:US' } }, network: { subscriptions: ['{secret:feed-1}'], nodes: ['{secret:node-1}', '{secret:node-2}'] }, proxy: { rules: [{}] } });
  put(join(data, 'secrets/keyring.json'), { keys: {} });
  put(join(data, 'network/assignments.json'), { us: { selector: 'region:US', id: 'US A' } });
  put(join(data, 'skills/order/SKILL.md'), '# order');
  put(join(data, 'audit/events.jsonl'), '');
  put(join(data, 'audit/declarative-scripts.json'), { a: {}, b: {} });
  put(join(data, 'tasks/1234.json'), {});
  table(join(data, 'tasks/schedules-abc.sqlite'), 'CREATE TABLE plans(id); CREATE TABLE runs(id); INSERT INTO plans VALUES(1),(2),(3); INSERT INTO runs VALUES(1)');
  table(join(data, 'tasks/access-abc.sqlite'), 'CREATE TABLE tokens(id); INSERT INTO tokens VALUES(1)');
  put(join(profile, 'waymark-instance.json'), { version: 1, id: 'abcdefgh' });
  table(join(profile, 'Default/Network/Cookies'), 'CREATE TABLE cookies(name); INSERT INTO cookies VALUES(1),(2)');
  table(join(profile, 'profiles/shop/engine-chrome/Default/Network/Cookies'), 'CREATE TABLE cookies(name); INSERT INTO cookies VALUES(1),(2),(3)');
  table(join(profile, 'profiles/gone/engine-firefox/cookies.sqlite'), 'CREATE TABLE moz_cookies(name); INSERT INTO moz_cookies VALUES(1)');
  put(join(profile, 'profiles/shop/waymark-session-cookies.enc'), 'sealed');
  const config = { settingsFile: join(data, 'settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: profile } };
  const read = (path: string) => readFileSync(join(data, path), 'utf8');
  return { root, data, profile, config, read, manifest: () => JSON.parse(read(`profile/${STATE_FILE}`)) as StateManifest };
}
const find = (inventory: ReturnType<typeof takeInventory>, id: string) => inventory.items.find(item => item.id === id)!;

test('#427 an external project backup selects registered state, not the surrounding folder', t => {
  const { root, data, profile, config } = data030(t);
  const file = join(root, 'config.json');
  put(file, config);
  put(join(data, 'unrelated.json'), {});
  put(join(data, 'audit/unrelated.txt'), 'other');
  const out = execFileSync(process.execPath, ['--import', 'tsx', 'src/core/state/cli.ts', 'backup-files', file], { encoding: 'utf8' });
  const files = new Set<string>(JSON.parse(out).files);
  for (const item of [profile, config.settingsFile, join(data, 'secrets'), join(data, 'tasks/schedules-abc.sqlite'), join(data, 'audit/declarative-scripts.json')]) {
    assert.ok(files.has(item), item);
  }
  for (const item of [data, join(data, 'audit'), join(data, 'unrelated.json'), join(data, 'audit/unrelated.txt')]) assert.ok(!files.has(item), item);
});

test('every kind of thing Waymark stores is found and counted, for each account', t => {
  const { config } = data030(t), inventory = takeInventory(statePlaces(config));
  assert.deepEqual(find(inventory, 'settings').counts, { profiles: 2, feeds: 1, publicLists: 0, nodes: 2, proxyRules: 1 });
  assert.deepEqual(find(inventory, 'schedules').counts, { schedules: 3, scheduleRuns: 1, sitePauses: 0, siteRefusals: 0, guestRefusals: 0, siteVisits: 0, scheduleItems: 0, tracks: 0, watchedFolders: 0 });
  assert.deepEqual([find(inventory, 'tokens').counts, find(inventory, 'skills').counts, find(inventory, 'scripts').counts], [{ tokens: 1 }, { skills: 1 }, { scripts: 2 }]);
  assert.deepEqual(find(inventory, 'cookies').profiles, { default: { cookies: 2 }, shop: { cookies: 3 }, us: { cookies: 0 }, gone: { cookies: 1 } }, 'a deleted account that left its folder is still counted');
  assert.deepEqual(find(inventory, 'session-cookies').counts, { sessionCopies: 1 });
  assert.deepEqual(inventory.unknown, []);
});

test('a rollback restores complete script reports and assistant state without counting a report as another run', t => {
  const { data, config, read } = data030(t);
  const paths = ['recipes/runs/a1.json', 'recipes/runs/a1/report.json', 'recipes/local/mine/waymark-package.json',
    'assistant/index.json', 'assistant/c_0123456789ab/conversation.json', 'assistant/c_0123456789ab/p3.json', 'secrets/assistant.enc'];
  for (const path of paths) put(join(data, path), { path });
  assert.deepEqual(find(takeInventory(statePlaces(config)), 'recipe-runs').counts, { recipeRuns: 1 });
  prepareState(config, { version: '0.42.0' });
  for (const path of paths) put(join(data, path), 'changed');
  assert.equal(undoUpgrade(config), true);
  for (const path of paths) assert.equal(read(path), JSON.stringify({ path }), path);
});

test('data of 0.30 is copied, brought to the new form and noted; the next start changes nothing', t => {
  const lab = data030(t);
  const start = prepareState(lab.config, { version: '0.31.0' })!;
  assert.deepEqual(JSON.parse(lab.read('network/assignments.json')), { us: { selector: 'region:US', id: 'US A', key: 'US A' } });
  // The profile store (#114) is made from the settings' profiles at the same start.
  assert.deepEqual([start.upgraded!.from, start.upgraded!.to, start.upgraded!.changed], ['before 0.31', '0.31.0', ['exits', 'profile-store']]);
  assert.equal(lab.manifest().formats.exits, 2);
  const copies = readdirSync(join(lab.data, 'state-backups'));
  assert.deepEqual(copies, [start.upgraded!.copy]);
  const note = lab.read(`profile/${STATE_FILE}`);
  assert.equal(prepareState(lab.config, { version: '0.31.0' })!.upgraded, undefined);
  assert.equal(lab.read(`profile/${STATE_FILE}`), note);
  assert.equal(readdirSync(join(lab.data, 'state-backups')).length, 1, 'no copy without an upgrade');
});

test('going back restores the old form, also after the data folder has moved', t => {
  const lab = data030(t), before = lab.read('network/assignments.json');
  prepareState(lab.config, { version: '0.31.0' });
  table(join(lab.data, 'tasks/schedules-abc.sqlite'), 'DELETE FROM plans');
  put(join(lab.data, 'tasks/schedules-abc.sqlite-journal'), 'of the new content');
  assert.equal(undoUpgrade(lab.config, lastCopy(lab.config)), false, 'an upgrade that was there before stays');
  const moved = join(lab.root, 'elsewhere');
  execFileSync(process.execPath, ['-e', 'require("fs").renameSync(process.argv[1], process.argv[2])', lab.data, moved]);
  const config = { settingsFile: join(moved, 'settings.json'), audit: { directory: join(moved, 'audit') }, browser: { userDataDir: join(moved, 'profile') } };
  assert.equal(undoUpgrade(config), true);
  assert.equal(readFileSync(join(moved, 'network/assignments.json'), 'utf8'), before);
  assert.equal(find(takeInventory(statePlaces(config)), 'schedules').counts.schedules, 3);
  assert.deepEqual([existsSync(join(moved, 'tasks/schedules-abc.sqlite-journal')), existsSync(join(moved, 'profile', STATE_FILE))], [false, false]);
  assert.equal(undoUpgrade(config), false);
});

test('data in a newer form stops the start and is not touched', t => {
  const lab = data030(t);
  put(join(lab.profile, STATE_FILE), { version: 1, app: '0.40.0', formats: { schedules: 9 }, upgrades: [] });
  assert.throws(() => prepareState(lab.config, { version: '0.31.0' }), /last used by Waymark 0\.40\.0.*Schedules and their results.*0\.31\.0 would damage it/s);
  assert.equal(JSON.parse(lab.read('network/assignments.json')).us.key, undefined);
  assert.equal(existsSync(join(lab.data, 'state-backups')), false);
  put(join(lab.profile, STATE_FILE), '{ damaged');
  assert.throws(() => prepareState(lab.config), /damaged/);
});

test('a step that fails or loses something is taken back', t => {
  const lab = data030(t), before = lab.read('audit/declarative-scripts.json');
  const withStep = (step: (text: string) => string): StateEntry[] => STATE_REGISTRY.map(entry => entry.id === 'scripts' ? { ...entry, format: 2, steps: { 2: step } } : entry);
  const reached = () => JSON.parse(lab.read('network/assignments.json')).us.key;
  assert.throws(() => prepareState(lab.config, { version: '0.31.0', registry: withStep(() => { throw new Error('no idea'); }) }), /no idea.*put back/s);
  assert.throws(() => prepareState(lab.config, { version: '0.31.0', registry: withStep(() => '{"a":{}}') }), /scripts 2 → 1.*put back/s);
  assert.equal(lab.read('audit/declarative-scripts.json'), before);
  assert.deepEqual([reached(), existsSync(join(lab.profile, STATE_FILE))], [undefined, false], 'the steps before it as well');
});

test('an empty folder gets a note and no copy; one that another process uses is left alone', t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-state-'));
  t.after(() => removeDir(root));
  const config = { settingsFile: join(root, 'settings.json'), audit: { directory: join(root, 'audit') }, browser: { userDataDir: join(root, 'profile') } };
  assert.equal(prepareState(config, { version: '1.0.0' })!.upgraded, undefined);
  assert.equal(existsSync(join(root, 'state-backups')), false);
  put(join(root, 'profile/waymark-userdata.lock'), { pid: process.ppid, processStartTime: '', startedAt: '' });
  assert.equal(prepareState(config, { version: '2.0.0' }), undefined);
  assert.equal(JSON.parse(readFileSync(join(root, 'profile', STATE_FILE), 'utf8')).app, '1.0.0');
});

test('five copies are kept, and nothing else in that folder is removed', t => {
  const lab = data030(t);
  put(join(lab.data, 'state-backups/mine/keep.txt'), 'x');
  for (let i = 1; i <= 7; i++) prepareState(lab.config, { version: `1.${i}.0`, now: new Date(Date.UTC(2027, 0, i)) });
  const copies = readdirSync(join(lab.data, 'state-backups')).sort();
  assert.deepEqual([copies.length, copies[0], copies.at(-1)], [6, '20270103T000000Z-1.2.0', 'mine']);
});

test('a copy that the disk has no room for leaves nothing, and costs none of the whole ones', t => {
  const lab = data030(t), copies = () => readdirSync(join(lab.data, 'state-backups')).sort();
  for (let i = 1; i <= 5; i++) prepareState(lab.config, { version: `1.${i}.0`, now: new Date(Date.UTC(2027, 0, i)) });
  const whole = copies(), real = fs.copyFileSync, before = lab.read('audit/declarative-scripts.json');
  const registry = STATE_REGISTRY.map((entry): StateEntry => entry.id === 'scripts' ? { ...entry, format: 2, steps: { 2: () => '{"a":{},"b":{},"c":{}}' } } : entry);
  t.after(() => { fs.copyFileSync = real; syncBuiltinESMExports(); });
  for (let i = 1; i <= 3; i++) {
    let left = 3;
    fs.copyFileSync = (from, to) => { real(from, to); if (!--left) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
    syncBuiltinESMExports();
    // It is started again and again, by a person or by the computer.
    assert.throws(() => prepareState(lab.config, { version: '2.0.0', registry, now: new Date(Date.UTC(2027, 1, i)) }), /no space left.*Nothing was changed/s);
  }
  fs.copyFileSync = real; syncBuiltinESMExports();
  assert.deepEqual(copies(), whole);
  assert.equal(lab.read('audit/declarative-scripts.json'), before);
  // What a power cut left of one goes with the next upgrade, and is not counted among the five.
  put(join(lab.data, 'state-backups/20270301T000000Z-1.5.0/0'), 'half');
  prepareState(lab.config, { version: '2.0.0', registry, now: new Date(Date.UTC(2027, 3, 1)) });
  assert.deepEqual(copies(), [...whole.slice(1), '20270401T000000Z-1.5.0']);
});

test('a link in a skill that leads nowhere stops no upgrade, and is there again after going back', t => {
  const lab = data030(t), link = join(lab.data, 'skills/order/latest');
  symlinkSync(join(lab.root, 'gone'), link, process.platform === 'win32' ? 'junction' : 'dir');
  const start = prepareState(lab.config, { version: '0.31.0' })!;
  assert.deepEqual([start.problem, start.upgraded!.changed.includes('exits')], [undefined, true]);
  rmSync(link, { recursive: true, force: true });
  assert.equal(undoUpgrade(lab.config), true);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
});

test('a loss is named with the account it concerns; what could not be read is not a loss', t => {
  const lab = data030(t), before = takeInventory(statePlaces(lab.config));
  removeDir(join(lab.profile, 'profiles/shop/engine-chrome'));
  removeDir(join(lab.data, 'secrets'));
  writeFileSync(join(lab.data, 'tasks/access-abc.sqlite'), 'not a database, long enough to be looked at as one');
  rmSync(join(lab.data, 'tasks/1234.json'));
  assert.deepEqual(lostBetween(before, takeInventory(statePlaces(lab.config))), ['Keys and sealed settings: gone', 'Cookies of shop: cookies 3 → 0']);
});

test('a file no entry covers is reported', t => {
  const lab = data030(t);
  put(join(lab.data, 'something-new.json'), {});
  put(join(lab.data, 'network/other.json'), {});
  assert.deepEqual(takeInventory(statePlaces(lab.config)).unknown, [join(lab.data, 'something-new.json'), join(lab.data, 'network', 'other.json')]);
});

/** File names in the source that are not state of an instance, and why. */
const ELSEWHERE: Record<string, string> = {
  'waymark-build.json': 'read-only manifest beside the external research executable, not part of instance data',
  'app.json': 'which app `waymark start` runs, written by the command line', 'instance-names.json': 'names of the instances of a computer, beside them and not in one',
  'window.json': 'where the window is that the instances of a computer share, beside them and not in one',
  'policy.json': 'written by `waymark update`, beside the instances of a computer; the console only reads it (#427)', 'status.json': 'the same',
  'default.json': 'configuration in the release', 'electron.json': 'configuration in the release', 'development.json': 'configuration in the release', 'local.json': 'configuration in the release', 'package.json': 'the release', 'waymark.json': 'configuration that `waymark run --data` writes anew at every start',
  'mcp.json': "an AI client's configuration", 'claude_desktop_config.json': "an AI client's configuration", 'mcp_config.json': "an AI client's configuration", 'mcp-config.json': "an AI client's configuration", 'opencode.json': "an AI client's configuration", '.claude.json': "an AI client's configuration", 'extensions.json': 'another program',
  'config.json': "another program's configuration (~/.browseros, #87), or that of one run of an experiment, removed with it", 'me.json': "a site's address in an auth recipe (#87)",
  'meta.json': 'inside a skill', 'manifest.json': 'inside secrets, during a key change', 'keyring.json': 'inside secrets, which has one entry as a whole', 'settings.enc': 'inside secrets, which has one entry as a whole',
  'result.json': 'inside the files of schedule runs, which have one entry as a whole (#220)',
  'assistant.enc': 'inside secrets, which has one entry as a whole (#423)',
  'index.json': 'the list inside the assistant folder, backed up with the conversations (#423)',
  'conversation.json': 'inside the assistant folder, backed up with its tool results (#423)',
  'changes.jsonl': 'what came since beside it (#480)', 'said.json': 'its words alone for the search, made again when they are missing (#480)',
  'messages.json': 'inside an extension package', '.waymark.json': 'inside extensions, which has one entry as a whole',
  '.waymark-skill.json': "beside the skill in an AI client's folder", 'install-targets.json': 'the release',
  'waymark-package.json': 'inside a plaza package, whose copies are in plaza/packages',
  'line.json': 'beside the manifest of a script of one\'s own in recipes/local, which has one entry as a whole (#443)',
  'instanceEnvironment.json': 'a list in the source', 'geo.json': 'the end of an address on the web, which says where a line leaves (#334)',
  'places.json': 'inside sync, which has one entry as a whole', 'computer.json': 'inside sync, which has one entry as a whole', 'sync.enc': 'inside secrets, which has one entry as a whole', 'inputs.enc': 'inside secrets, which has one entry as a whole', 'cookies.json': 'inside a version of a synced profile, which is encrypted and never a file of its own',
  'inputs.json': 'what the script of a run is told, removed when it ends', 'before.json': 'what the script of a run is told, removed when it ends',
  ...Object.fromEntries(['packs', 'recipes'].flatMap(kind => readdirSync(`src/core/plaza/${kind}`).map(file => [file, 'a built-in package in the release'])))
};

test('every file name the source reads or writes has its place in the registry', () => {
  const missing = new Set<string>();
  // Patterns such as *.json, which would let every name through, prove nothing about a name.
  const patterns = STATE_REGISTRY.flatMap(({ files }) => files.map(file => file.split('/').at(-1)!)).filter(file => !/^\*(\.\w+)?$/.test(file));
  const known = (name: string) => Object.hasOwn(ELSEWHERE, name) || covers([{ files: patterns } as StateEntry], name);
  assert.equal(known('something-new.json'), false);
  for (const path of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (!/\.(ts|cts)$/.test(path) || /^(web|core[\\/]state)[\\/]/.test(path)) continue;
    for (const [, name] of readFileSync(join('src', path), 'utf8').matchAll(/['"`/]([\w.-]*[\w-]\.(?:json|jsonl|sqlite|enc|bin|db|token))['"`]/g)) if (!known(name)) missing.add(`${path}: ${name}`);
  }
  assert.deepEqual([...missing], [], 'enter each in src/core/state/registry.ts, or above with the reason why it is not state');
});

test('what a power cut left between the two renames of a write on Windows comes back at the start; the rest of it goes', t => {
  const lab = data030(t), ended = spawnSync(process.execPath, ['-e', '']).pid;
  prepareState(lab.config, { version: '0.31.0' });
  /** As replaceDisplacing leaves it when the power goes: the old file moved aside, the new one not yet in its place. */
  const cut = (file: string, next: string, pid = ended) => {
    const beside = (hex: string) => join(dirname(file), `.${basename(file)}.${pid}.${hex.repeat(12)}.tmp`);
    renameSync(file, beside('a')); utimesSync(beside('a'), 1_700_000_000, 1_700_000_000);
    writeFileSync(beside('b'), next);
  };
  const persona = join(lab.profile, 'profiles/shop/persona.json'), settings = join(lab.data, 'settings.json'), plaza = join(lab.data, 'plaza/registry.json'), held = join(lab.data, 'ui-config.json');
  put(persona, { seed: 'before' }); put(plaza, { installed: {} }); put(held, {});
  cut(persona, '{"seed":"now"}');
  cut(join(lab.profile, STATE_FILE), lab.read(`profile/${STATE_FILE}`));
  cut(plaza, '{"installed":{"acme.shop":{}}}');
  cut(held, '{"zoom":2}', process.ppid);
  cut(settings, JSON.stringify({ profiles: JSON.parse(lab.read('settings.json')).profiles, uiLanguage: 'en' }));
  cut(join(lab.data, 'secrets/keyring.json'), '{"version":1,"keys":{},"files":{}}');
  // Half of a first write, and one that was cut before the target was touched.
  put(join(lab.data, `.sync.json.${ended}.${'c'.repeat(12)}.tmp`), '{"ha');
  put(join(lab.profile, `.waymark-instance.json.${ended}.${'c'.repeat(12)}.tmp`), '{"ha');

  const form = join(lab.root, 'form.json');
  put(form, { settingsFile: settings, audit: lab.config.audit, browser: lab.config.browser });
  const config = loadConfig('server', { form, quiet: true });
  assert.deepEqual([Object.keys(config.profiles ?? {}), config.uiLanguage, existsSync(join(lab.data, 'secrets/keyring.json'))], [['shop', 'us'], 'en', true], 'the settings are read before anything else');
  assert.equal(prepareState(lab.config, { version: '0.31.0' })!.upgraded, undefined, 'it still knows which release wrote the data');
  assert.deepEqual([readFileSync(persona, 'utf8'), readFileSync(plaza, 'utf8')], ['{"seed":"now"}', '{"installed":{"acme.shop":{}}}']);
  assert.deepEqual([existsSync(held), existsSync(join(lab.data, 'sync.json')), JSON.parse(lab.read('profile/waymark-instance.json')).id], [false, false, 'abcdefgh'], 'a process that runs finishes its own');
  const left = readdirSync(lab.data, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.tmp')).map(name => basename(name).split('.')[1]);
  assert.deepEqual(left, ['ui-config', 'ui-config']);
});
