import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { withAccess } from '../src/core/auth/access.js';
import { secretIn } from '../src/ecosystem/secretText.js';
import { profileDataDir } from '../src/profiles.js';
import { fitSkill, installSkills, skillLength } from '../src/tasks/skillInstall.js';
import { MEMORY_FILE, ProfileMemory } from '../src/tasks/ProfileMemory.js';
import { SkillStore } from '../src/tasks/skills.js';
import type { AppConfig } from '../src/types.js';
import { accessServer } from './fixtures/accessServer.js';
import { chromeServer } from './fixtures/chromeServer.js';

// #110: what is noted about a profile, a short list of skills, and the skill that agents get.

function memories() {
  const config = { browser: { userDataDir: mkdtempSync(join(tmpdir(), 'wm-memory-')) }, profiles: { a: {}, b: {} } } as unknown as AppConfig;
  const ledger: any[] = [];
  const memory = new ProfileMemory(config, { record: (event: never) => { ledger.push(event); return event; } } as never);
  return { memory, ledger, file: (profile: string) => join(profileDataDir(config, profile), MEMORY_FILE) };
}
const code = (expected: string, more: (error: any) => boolean = () => true) => (error: any) => error.code === expected && more(error);

test('two writers of different facts both keep theirs; a text is replaced only by who saw it', () => {
  const { memory, file } = memories();
  const seen = memory.read('a').revision;
  memory.remember('a', { facts: { workspace: 'Acme EU' }, expectedRevision: seen });
  memory.remember('a', { facts: { language: 'English' }, expectedRevision: seen });
  assert.deepEqual(memory.read('a').facts, { workspace: 'Acme EU', language: 'English' });
  assert.throws(() => memory.remember('a', { facts: { workspace: 'Acme US' }, expectedRevision: seen }), code('CONFLICT', ({ data }) => data.current === 'Acme EU'));

  const { revision } = memory.remember('a', { sopPlaybook: '1. Open' });
  assert.equal(memory.remember('a', { sopPlaybook: '1. Open 2. Export', expectedRevision: revision }).sopPlaybook, '1. Open 2. Export');
  assert.throws(() => memory.remember('a', { sopPlaybook: 'mine', expectedRevision: revision }), code('CONFLICT', ({ data }) => data.field === 'sopPlaybook' && data.current === '1. Open 2. Export' && data.revision === revision + 1 && /expectedRevision/.test(data.hint)));
  assert.throws(() => memory.remember('a', { sopPlaybook: 'mine' }), code('CONFLICT'), 'also without saying what was seen');
  assert.throws(() => memory.remember('a', { sopPlaybook: null }), code('CONFLICT'));
  // A fact written in between is no reason to refuse the text.
  const read = memory.read('a').revision;
  memory.remember('a', { facts: { more: 'x' } });
  assert.equal(memory.remember('a', { sopPlaybook: 'new', expectedRevision: read }).sopPlaybook, 'new');

  // What a person changes in the file counts, and what they mistype is not written over.
  const data = JSON.parse(readFileSync(file('a'), 'utf8'));
  data.facts.language.text = 'German';
  writeFileSync(file('a'), JSON.stringify(data));
  assert.equal(memory.read('a').facts.language, 'German');
  writeFileSync(file('a'), '{ "revision": 3, "facts": ');
  assert.throws(() => memory.remember('a', { facts: { x: 'y' } }), code('UNSUPPORTED', ({ message }) => message.includes(file('a'))));
  assert.equal(readFileSync(file('a'), 'utf8'), '{ "revision": 3, "facts": ');
  assert.equal(memory.summary('a'), undefined);
});

test('a profile keeps 25 facts, says which are oldest, and forgets', () => {
  const { memory, ledger } = memories();
  for (let n = 0; n < 25; n++) memory.remember('a', { facts: { [`f${n}`]: `v${n}` } });
  assert.throws(() => memory.remember('a', { facts: { f25: 'x' } }), code('USAGE', ({ message }) => /25 facts.*Nothing was saved.*f0, f1/.test(message)));
  assert.equal(Object.keys(memory.remember('a', { facts: { f0: null, f25: 'x' } }).facts).length, 25);
  for (const wrong of [undefined, {}, { fact: { a: 'b' } }, { facts: { a: 'x'.repeat(501) } }, { facts: { a: 1 } }, { lastUrl: 'file:///etc/passwd' }, { lastUrl: 'x' }, { expectedRevision: 1 }]) assert.throws(() => memory.remember('a', wrong), code('USAGE', error => Boolean(error.data.example)), JSON.stringify(wrong));
  const { revision } = memory.read('a');
  assert.deepEqual(memory.forget('a'), { profile: 'a', forgotten: true, revision: revision + 1 });
  assert.deepEqual(memory.read('a'), { profile: 'a', revision: revision + 1, facts: {} });
  assert.equal(memory.forget('a').forgotten, false);
  assert.doesNotMatch(JSON.stringify(ledger), /v24|"x"/, 'the ledger says how much, not what');
});

test('what signs somebody in is refused, without repeating it; ordinary notes are not', () => {
  const { memory, file } = memories();
  const secrets = ['key sk-abcdefgh12345678', 'Authorization: Bearer abcdef123456', 'send Bearer eyJhbGciOiJIUzI1NiJ9.x', 'The code was 482913', 'code 482913.', 'use 123 456 today', '验证码 4829', '密码：hunter2!', 'password is Tr0ub4dor', 'Cookie: sid=99aa88bb', 'https://x.example/cb?token=abc123def', 'ghp_abcdefghijklmnop1234', '4111 1111 1111 1111', 'd41d8cd98f00b204e9800998ecf8427e', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', '-----BEGIN RSA PRIVATE KEY-----'];
  for (const text of secrets) for (const change of [{ notes: text }, { sopPlaybook: text }, { facts: { f: text } }]) {
    assert.throws(() => memory.remember('a', change), code('USAGE', ({ message }) => /seems to hold .*Nothing was saved/.test(message) && !message.includes(text) && !message.includes('482913')), text);
  }
  assert.throws(() => memory.remember('a', { facts: { password: 'hunter2' } }), code('USAGE'), 'the name of a fact is part of what it says');
  assert.equal(existsSync(file('a')), false);
  for (const text of ['Opens in "Acme EU"; sign in as ops@acme.example', 'Password is in the team vault', 'Report 2026-12-24, 1,204,000 rows, id SH600519', '600519.SH', 'Bearer of news', 'https://shop.example/orders/482913 and https://www.notion.so/Plan-d41d8cd98f00b204e9800998ecf8427e', 'Wait 30000 ms, then page 12', '+86 138 0013 8000', '密码由管理员重置', 'internationalisation_of_the_whole_product_name']) assert.equal(secretIn(text), undefined, text);
  assert.equal(memory.remember('a', { lastUrl: 'https://me:pw@app.example/r?tab=2&access_token=abc#x' }).lastUrl, 'https://app.example/r?tab=2&access_token=***#x');
  assert.equal(memory.remember('a', { lastUrl: 'https://app.example/orders/482913?s=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789' }).lastUrl, 'https://app.example/orders/482913');
});

test('a profile sees only its own memory, and nobody gets any without asking', async t => {
  const { memory } = memories();
  memory.remember('a', { facts: { only: 'in a' } });
  assert.deepEqual(memory.read('b').facts, {});
  assert.throws(() => memory.read('nobody'), /Unknown profile/);
  const onlyB = { principal: { kind: 'token', scopes: ['read', 'act'], profiles: ['b'], tokenId: 't' } } as never;
  assert.throws(() => withAccess(onlyB, () => memory.read('a')), code('ACCESS_DENIED'));
  assert.throws(() => withAccess(onlyB, () => memory.remember('a', { notes: 'x' })), code('ACCESS_DENIED'));

  const s = await accessServer({ access: 'token' });
  t.after(() => s.close());
  const master = s.master(), { body } = await s.send('/api/tokens', { token: master, body: { label: 'default only', scopes: ['read', 'act'], profiles: ['default'] } });
  assert.equal((await s.call(master, 'profiles', { action: 'remember', profile: 'work', memory: { notes: 'the marker of work' } })).error, false);
  for (const args of [{ action: 'memory', profile: 'work' }, { action: 'forget', profile: 'work' }]) assert.equal((await s.call(body.token, 'profiles', args)).value.code, 'ACCESS_DENIED');
  assert.equal((await s.send('/api/profiles/work/memory', { token: body.token })).status, 403);
  assert.equal((await s.call(body.token, 'profiles', { action: 'remember', profile: 'default', memory: { notes: 'own' } })).value.notes, 'own');
  // A list says that there is something, not what.
  const listed = (await s.call(master, 'profiles', {})).value;
  assert.deepEqual(listed.profiles.find((profile: any) => profile.name === 'work').memory, { facts: 0, notes: true });
  const calls = [await s.call(master, 'profiles', {}), await s.call(master, 'tabs', {}), await s.call(master, 'whoami', {}), await s.call(master, 'tabs', { action: 'new', url: 'https://example.com', profile: 'work' })];
  const tools = await s.send('/mcp', { token: master, headers: { accept: 'application/json, text/event-stream', 'x-waymark-stateless': '1' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  assert.doesNotMatch(JSON.stringify(calls) + tools.text, /the marker of work/);
  // Over HTTP a person edits the same thing, and hears of an agent that was faster.
  const mine = (await s.send('/api/profiles/work/memory', { token: master })).body;
  assert.equal((await s.send('/api/profiles/work/memory', { token: master, method: 'PATCH', body: { notes: 'mine', expectedRevision: mine.revision } })).body.notes, 'mine');
  assert.equal((await s.send('/api/profiles/work/memory', { token: master, method: 'PATCH', body: { notes: 'late', expectedRevision: mine.revision } })).status, 409);
});

const skill = (root: string, name: string, description: string, sites: string[], runs = 0, text = '# Steps\n1. Go') => {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${text}\n`);
  writeFileSync(join(root, name, 'meta.json'), JSON.stringify({ sites, runs, createdAt: '2026-12-01T00:00:00Z' }));
};

test('the list of skills is a line each and can be asked for one site; a text edited on disk counts at the next call', () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-skills-')), store = new SkillStore(root, {} as never);
  assert.deepEqual(store.indexPrompt(), { count: 0, index: '' });
  skill(root, 'weekly-report', 'Export the weekly report', ['https://reports.example.com'], 1, 'long '.repeat(2000));
  skill(root, 'buy-tea', `Order tea ${'very '.repeat(60)}`, ['https://www.tea.example', 'https://pay.example'], 9);
  const all = store.indexPrompt();
  assert.equal(all.count, 2);
  assert.match(all.index, /^buy-tea: Order tea .{100,130}… \[tea\.example, pay\.example\]\nweekly-report: Export the weekly report \[reports\.example\.com\]$/);
  assert.equal(store.indexPrompt('https://example.com/x').index, 'weekly-report: Export the weekly report [reports.example.com]');
  assert.match(store.indexPrompt('nowhere.example').hint!, /None is for nowhere\.example; there are 2/);
  for (let n = 0; n < 70; n++) skill(root, `s${n}`, 'x', ['https://many.example']);
  assert.match(store.indexPrompt('many.example').hint!, /10 more/);

  const file = join(root, 'weekly-report', 'SKILL.md'), before = store.get('weekly-report')!, stamp = statSync(file);
  assert.equal(store.get('weekly-report')!.markdown, before.markdown);
  // Same length and same modification time, as some editors and sync programs leave it.
  writeFileSync(file, before.markdown!.replace('Export the weekly', 'Upload the weekly'));
  utimesSync(file, stamp.atime, stamp.mtime);
  assert.match(store.get('weekly-report')!.markdown!, /Upload the weekly/);
  assert.match(store.indexPrompt('example.com').index, /Upload the weekly/);
});

test('over MCP: skills lists lines, with a name it returns the text, and the old tool answers as before', async t => {
  const s = await accessServer();
  t.after(() => s.close());
  const root = join(s.config.taskDirectory!, '..', 'skills');
  skill(root, 'weekly-report', 'Export the weekly report', ['https://reports.example.com']);
  // `skills` is in the short lists only; the full one keeps the three old tools.
  const skills = async (args: object) => {
    const { body } = await s.send('/mcp?profile=extended', { headers: { accept: 'application/json, text/event-stream', 'x-waymark-stateless': '1' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skills', arguments: args } } });
    const text: string = body.result.content[0].text;
    return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_')));
  };
  assert.deepEqual(await skills({ site: 'reports.example.com' }), { count: 1, index: 'weekly-report: Export the weekly report [reports.example.com]' });
  assert.match((await skills({ name: 'weekly-report' })).markdown, /# Steps/);
  skill(root, 'weekly-report', 'Now something else', []);
  assert.match((await skills({})).index, /Now something else/, 'without a restart');
  assert.equal((await s.call(undefined, 'list_skills', {})).value[0].name, 'weekly-report');
  assert.equal((await s.send('/api/skills')).body[0].description, 'Now something else');
});

const sourceText = readFileSync('skills/waymark-browser/SKILL.md', 'utf8');
const text = sourceText.replaceAll('\r\n', '\n');
test('the skill for agents names what saves calls, and what it shows works', async t => {
  assert.match(text, /^---\nname: waymark-browser\ndescription: [^\n]{40,1024}\n---\n/);
  for (const word of ['batch', 'expect', 'grep', 'since', 'request_human_help', 'await_human_help']) assert.match(text, new RegExp(word));

  const s = await chromeServer({ '/': `<!doctype html><title>Form</title><h1>Invoice total</h1><p>${'Words that nobody needs. '.repeat(40)}</p><input aria-label="Name"><input aria-label="Mail"><select aria-label="Country"><option>France<option>Germany</select><button onclick="document.querySelector('output').textContent='Saved '+document.querySelector('select').value">Save</button><output></output>` });
  t.after(() => s.close());
  const { WaymarkClient } = await import('../npm/sdk/index.mjs');
  await using wm = new WaymarkClient({ url: s.base, agent: 'skill', session: 'skill' });
  const shown = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(([, json]) => JSON.parse(json)), batch = shown.find(({ steps }) => steps), remember = shown.find(({ memory }) => memory), collecting = shown.find(({ plan }) => plan?.recipe);
  await wm.navigate(s.site);
  const { refs } = await wm.snapshot(), byName = (name: string) => Object.values(refs!).find(item => item.name.startsWith(name))!.ref;
  const given: Record<string, string> = { e3: byName('Name'), e4: byName('Mail'), e5: byName('Country') };
  const done = await wm.batch(JSON.parse(JSON.stringify(batch).replace(/"(e[345])"/g, (_, ref) => `"${given[ref]}"`)));
  assert.deepEqual([done.ok, done.completed, done.steps.at(-1)!.outcome], [true, 3, 'verified'], JSON.stringify(done));
  assert.equal((await wm.read({ grep: '/total|invoice/i' })).matches, 1);
  await wm.read({ limit: 4000 });
  assert.equal((await wm.read({ limit: 4000, ifNoneMatch: 'last' }) as any).unchanged ?? 'missing', true);
  const since = await wm.snapshot({ since: 'last' });
  assert.ok(JSON.stringify(since).includes('Germany') && !since.text?.includes('Mail" empty'), JSON.stringify(since));
  assert.equal((await wm.snapshot({ since: 'last' }) as any).unchanged, true);
  assert.equal((await wm.profiles({ ...remember, profile: 'default' }) as any).facts.workspace, remember.memory.facts.workspace);
  const tools = new Map((await wm.tools()).map(tool => [tool.name, (tool.inputSchema as any).properties?.action?.enum as string[] | undefined]));
  for (const [, name, action] of text.matchAll(/`(\w+) \{(?:action: "(\w+)")?/g)) {
    // These two are only in the shorter lists (NOT_IN_FULL in toolProfiles.ts).
    assert.ok(tools.has(name) || ['skills', 'discover'].includes(name), name);
    if (action) assert.ok(tools.get(name)?.includes(action), `${name} has no ${action}`);
  }
  const { id, inputs } = collecting.plan.recipe;
  const offered = JSON.parse(JSON.stringify(await wm.call('plugins', { action: 'plaza_search', name: 'watch.' }))), found = offered.packages.find((item: any) => item.id === id);
  assert.ok(found, `the plaza offers ${id}`);
  assert.deepEqual(Object.keys(inputs).filter(name => !JSON.stringify(found).includes(`"${name}"`)), [], 'with these inputs');
  assert.equal((await wm.tabs({ action: 'close', filter: { task: 'mine' } }) as any).ok ?? true, true);
  assert.equal((await wm.tabs({ mine: true })).mine.length, 0);
});

test('install-skills: found clients, one copy where clients share, again changes nothing, an edited copy stays; the console does the same', t => {
  const homes = ['py', 'ts'].map(() => mkdtempSync(join(tmpdir(), 'wm-home-')));
  const python = ['python3', 'python'].find(name => { try { execFileSync(name, ['-c', 'import sys; assert sys.version_info >= (3, 9)'], { stdio: 'ignore' }); return true; } catch { return false; } });
  const cli = (home: string, ...more: string[]) => JSON.parse(execFileSync(python!, ['-m', 'waymark_browser', 'install-skills', '--home', home, '--json', ...more], { env: { ...process.env, PYTHONPATH: resolve('cli/src'), PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8' })).clients;
  const both = (check: (placed: any[], home: string) => void) => { for (const [i, home] of homes.entries()) if (i || python) check(i ? installSkills(home) : cli(home), home); };
  const said = (placed: any[]) => placed.map(({ client, status }) => `${client}:${status}`);
  if (!python) t.diagnostic('no Python: only the console was checked');

  // Nothing found: whoever asks for it gets it everywhere.
  both(placed => assert.deepEqual(said(placed), ['claude-code:installed', 'codex:installed', 'cursor:shared', 'antigravity:installed']));
  both((placed, home) => {
    // Cursor has no folder here, and its skill comes with the others.
    assert.deepEqual(said(placed), ['claude-code:current', 'codex:current', 'antigravity:current']);
    assert.equal(readFileSync(join(home, '.agents/skills/waymark-browser/SKILL.md'), 'utf8'), sourceText);
    const entry = 'waymark-hot-lists-and-trending-topics';
    assert.equal(readFileSync(join(home, '.agents/skills', entry, 'SKILL.md'), 'utf8'), readFileSync(resolve('skills', entry, 'SKILL.md'), 'utf8'));
    assert.equal(existsSync(join(home, '.claude/skills', entry)), false);
  });
  // An older version of ours is brought up to date, one with other line ends is the same, one that somebody edited stays.
  for (const home of homes) {
    const mark = (client: string) => join(home, client, 'waymark-browser');
    writeFileSync(join(mark('.claude/skills'), 'SKILL.md'), 'my own');
    writeFileSync(join(mark('.agents/skills'), 'SKILL.md'), text.replaceAll('\n', '\r\n'));
    writeFileSync(join(mark('.gemini/config/skills'), 'SKILL.md'), 'old');
    writeFileSync(join(mark('.gemini/config/skills'), '.waymark-skill.json'), JSON.stringify({ sha256: 'cba06b5736faf67e54b07b561eae94395e774c517a7d910a54369e1263ccfbd4' }));
  }
  both((placed, home) => {
    assert.deepEqual(said(placed), ['claude-code:kept', 'codex:current', 'antigravity:updated']);
    assert.equal(readFileSync(join(home, '.claude/skills/waymark-browser/SKILL.md'), 'utf8'), 'my own');
  });
  if (python) {
    assert.deepEqual(said(cli(homes[0], '--client', 'claude-code', '--force')), ['claude-code:updated']);
    assert.equal(readFileSync(join(homes[0], '.claude/skills/waymark-browser/SKILL.md.bak'), 'utf8'), 'my own');
    assert.throws(() => cli(homes[0], '--client', 'nobody'), /Unknown client nobody/);
  }
  const single = mkdtempSync(join(tmpdir(), 'wm-home-'));
  mkdirSync(join(single, '.cursor'));
  assert.deepEqual(said(installSkills(single)), ['cursor:installed']);
  assert.equal(existsSync(join(single, '.claude')), false, 'no folder for a client that is not here');
});

test('the skill has no length of its own: whoever wants it shorter says how long, and the rest waits in a file beside it', t => {
  const count = (part: string) => part.split(/\s+/).filter(Boolean).length, sections = (part: string) => part.split(/^(?=## )/m).filter(section => section.startsWith('## ') && !section.startsWith('## The rest')).map(section => section.trimEnd());
  const python = ['python3', 'python'].find(name => { try { execFileSync(name, ['-c', 'import sys; assert sys.version_info >= (3, 9)'], { stdio: 'ignore' }); return true; } catch { return false; } });
  const env = { ...process.env, PYTHONPATH: resolve('cli/src'), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' }, sizes = [0, 200, 700, 1200, count(text) - 1, count(text), 9999];
  const theirs = python ? JSON.parse(execFileSync(python, ['-c', 'import json,sys\nfrom waymark_browser.skill_install import fit\ntext,sizes=json.load(sys.stdin)\nprint(json.dumps([fit(text,n) for n in sizes]))'], { env, input: JSON.stringify([text.replaceAll('\r\n', '\n'), sizes]), encoding: 'utf8' })) as Array<[string, string]> : undefined;
  if (!python) t.diagnostic('no Python: only the console was checked');
  assert.deepEqual(fitSkill(text), { text, more: '' }, 'all of it, as long as nobody says otherwise');
  for (const [i, words] of sizes.entries()) {
    const { text: main, more } = fitSkill(text.replaceAll('\r\n', '\n'), words);
    if (theirs) assert.deepEqual([main, more], theirs[i], `the command line does the same with ${words}`);
    assert.deepEqual([...sections(main), ...sections(more)].sort(), sections(text.replaceAll('\r\n', '\n')).sort(), `nothing is lost at ${words}`);
    assert.match(main, /^---\nname: waymark-browser\ndescription: /);
    assert.equal(more === '', words >= count(text));
    if (more) for (const section of sections(more)) assert.ok(main.includes(section.split('\n')[0].slice(3)), 'and named in the main file');
  }

  // An update keeps the length that was chosen; "all" takes it back.
  const home = mkdtempSync(join(tmpdir(), 'wm-home-')), folder = join(home, '.claude/skills/waymark-browser'), main = () => readFileSync(join(folder, 'SKILL.md'), 'utf8');
  mkdirSync(join(home, '.claude'));
  const status = (words?: number | 'all') => installSkills(home, undefined, words)[0].status;
  assert.equal(status(700), 'installed');
  assert.ok(existsSync(join(folder, 'more.md')) && count(main()) < 800);
  assert.deepEqual(skillLength(home), { whole: count(text), words: 700 });
  assert.equal(status(), 'current');
  writeFileSync(join(folder, 'SKILL.md'), 'of an earlier version');
  writeFileSync(join(folder, '.waymark-skill.json'), JSON.stringify({ sha256: createHash('sha256').update('of an earlier version').digest('hex'), words: 700 }));
  assert.equal(status(), 'updated');
  assert.ok(count(main()) < 800, 'still the length that was chosen');
  assert.equal(status('all'), 'updated');
  assert.equal(main(), sourceText);
  assert.equal(existsSync(join(folder, 'more.md')), false);
  assert.deepEqual(skillLength(home), { whole: count(text) });
});
