import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { encryptingEngine, replaceSavedSignIns, SavedSignIns, windowsRoundTrip, type CookieProtection } from '../src/browser/cookies/savedSignIns.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import type { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { doctorHealth } from '../src/http/doctorApi.js';
import { publicProfileSettings } from '../src/http/profileApi.js';
import { registerChallengeHelpTools } from '../src/mcp/tools/challengeHelp.js';
import type { ToolContext } from '../src/mcp/tools/context.js';
import { HumanHelp } from '../src/tasks/HumanHelp.js';
import { identifyTaskClient, TaskStore } from '../src/tasks/TaskStore.js';
import { removeDir } from './fixtures/removeDir.js';

/** A Waymark whose Windows gives this verdict, with nothing launched. */
async function waymark(t: TestContext, verdict: CookieProtection, uiLanguage = 'en') {
  const root = mkdtempSync(join(tmpdir(), 'wm-143-')), settingsFile = join(root, 'settings.json'), form = join(root, 'form.json');
  writeFileSync(settingsFile, JSON.stringify({ uiLanguage, profiles: { work: { engine: 'chrome' }, own: { engine: 'electron' }, fox: { engine: 'firefox' }, reader: { engine: 'edge', cookies: { anonymous: true } } } }));
  writeFileSync(form, JSON.stringify({ settingsFile, browser: { headless: true, engine: 'electron', userDataDir: join(root, 'data'), restoreWorkspace: false }, audit: { directory: join(root, 'audit') } }));
  const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
  config.network = { ...config.network!, checkEgress: false };
  const restore = replaceSavedSignIns(new SavedSignIns(async () => verdict, 'win32'));
  const capabilities = await createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  t.after(async () => { restore(); await runtime.close(); await capabilities.close?.(); removeDir(root); });
  return { root, config, runtime };
}

test('#143: Windows is asked once per ten minutes; other systems, and a question nobody answered, are not called a failure', async t => {
  // The patience of a check does not keep a process alive (bounded()), and in a test nothing else does.
  const awake = setInterval(() => undefined, 1000);
  t.after(() => clearInterval(awake));
  let asked = 0, now = 0;
  const check = new SavedSignIns(async () => { asked++; return 'fails'; }, 'win32', () => now);
  assert.equal(check.last, undefined);
  assert.deepEqual(await Promise.all([check.check(), check.check()]), ['fails', 'fails']);
  assert.deepEqual([asked, check.last], [1, 'fails']);
  now = 10 * 60_000 + 1;
  await check.check();
  assert.equal(asked, 2);
  assert.equal(await new SavedSignIns(async () => { throw new Error('no PowerShell'); }, 'win32').check(), 'unknown');
  const answers: Array<CookieProtection | undefined> = ['fails', undefined, 'unknown', 'works'], said: CookieProtection[] = [];
  const moody = new SavedSignIns(async () => { const answer = answers.shift(); if (!answer) throw new Error('busy'); return answer; }, 'win32', () => now);
  for (let start = 0; start < 4; start++) { said.push(await moody.check()); now += 10 * 60_000 + 1; }
  assert.deepEqual([said, moody.last], [['fails', 'fails', 'fails', 'works'], 'works'], 'no answer takes nothing back');
  let answer!: (verdict: CookieProtection) => void;
  const slow = new SavedSignIns(() => new Promise(done => { answer = done; }), 'win32', () => now, 20);
  assert.equal(await slow.check(), 'unknown', 'a browser waits only so long');
  answer('fails');
  assert.deepEqual([await slow.check(), slow.last], ['fails', 'fails'], 'a late answer still counts');
  assert.equal(await new SavedSignIns(async () => { throw new Error('never asked'); }, 'linux').check(), 'works');
});

test('#143: the real round trip on Windows gives a verdict and leaves no file', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const before = readdirSync('.');
  assert(['works', 'fails'].includes(await windowsRoundTrip()));
  assert.deepEqual(readdirSync('.'), before);
});

test('#143: the script that asks Windows writes no file and prints only its verdict', () => {
  const source = readFileSync('src/browser/cookies/savedSignIns.ts', 'utf8');
  const script = source.slice(source.indexOf('const ROUND_TRIP = `'), source.indexOf('`;'));
  assert.doesNotMatch(script, /Out-File|Set-Content|Add-Content|WriteAll|>/, 'nothing is stored');
  // A bare expression is what PowerShell prints: only these three words are one.
  const printed = [...script.matchAll(/(?:^|[{;])\s*('[^']*'|\$\w+)\s*(?=[};\r\n])/gm)].map(match => match[1]);
  assert.deepEqual([...new Set(printed)].sort(), ["'fails'", "'unknown'", "'works'"]);
});

test('#143: with a failing check the profiles list and the profile card warn, only for browsers that encrypt cookies', async t => {
  const { config, runtime } = await waymark(t, 'fails');
  const rows = new Map((await runtime.profiles()).map(row => [row.name, (row as { signInWarning?: string }).signInWarning]));
  assert.match(rows.get('work')!, /^Windows cannot encrypt cookies .* Google Chrome saves none: .* only until the browser closes\.$/);
  assert.deepEqual([rows.get('own')?.includes('Chromium'), rows.get('fox'), rows.get('reader')], [true, undefined, undefined], 'server mode runs its own Chromium; Firefox does not encrypt; an anonymous profile keeps no sign-in');
  assert.equal(encryptingEngine(config, 'own', true), undefined, 'the desktop app\'s own tabs do not encrypt cookies');
  const cards = new Map(publicProfileSettings(config, runtime).map(card => [card.name, (card as { signInsKept?: boolean }).signInsKept]));
  assert.deepEqual([cards.get('work'), cards.get('fox'), cards.get('reader')], [false, undefined, undefined]);
});

test('#143: with a working check, or none that answered, nothing is said', async t => {
  for (const verdict of ['works', 'unknown'] as const) {
    const { config, runtime } = await waymark(t, verdict);
    assert((await runtime.profiles()).every(row => !('signInWarning' in row)), verdict);
    assert(publicProfileSettings(config, runtime).every(card => !('signInsKept' in card)), verdict);
    assert.equal(await runtime.signInWarning({ profile: 'work' }), undefined);
  }
});

test('#143: a request for a sign-in tells the person, in their language, how long it will last; other requests stay as they are', async t => {
  const { root, runtime } = await waymark(t, 'fails', 'zh-CN');
  const tasks = new TaskStore(join(root, 'tasks')), help = new HumanHelp(tasks), task = tasks.connect('test', identifyTaskClient());
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ kind: string; reason: string }>>();
  const actor = { agent: 'codex', source: 'declared', transport: 'mcp-http', taskId: task.id } as Actor;
  registerChallengeHelpTools({
    server: { registerTool: (name: string, _spec: unknown, run: never) => { tools.set(name, run); } }, runtime, tasks, help, desktop: true,
    wrap: (_name: string, run: (args: unknown, actor: Actor) => unknown) => (args: unknown) => run(args, actor)
  } as unknown as ToolContext, {} as ChallengeBroker);
  const ask = tools.get('request_human_help')!;
  const login = await ask({ kind: 'login', reason: '请登录后台' });
  assert.match(login.reason, /^请登录后台\nWindows 无法在 Waymark 所在的会话里加密 Cookie，Chromium 不会保存它们/);
  assert.equal((await ask({ kind: 'approval', reason: '请确认' })).reason, '请确认');
  assert.match(help.requestHostLogin(task.id, 7, await runtime.signInWarning({ profile: 'work' })).reason, /return control .*\nWindows 无法/);
  assert.doesNotMatch(help.requestHostLogin(task.id, 8).reason, /\n/);
});

test('#143: waymark doctor reads the verdict from /health, once there is one, and nothing else', async t => {
  const { config, runtime } = await waymark(t, 'fails');
  assert.deepEqual(doctorHealth(config), { settingsProblems: [] }, 'nobody asked yet');
  await runtime.signInWarning({ profile: 'work' });
  assert.deepEqual(doctorHealth(config), { settingsProblems: [], cookieProtection: 'fails' });
});
