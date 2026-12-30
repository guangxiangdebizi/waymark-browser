import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { browserPidOf } from '../src/browser/engine/ownedProcess.js';
import { MemoryGovernor } from '../src/browser/hygiene/MemoryGovernor.js';
import { parkSingleTab } from '../src/browser/hygiene/TabEvictor.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { HYGIENE_DEFAULTS } from '../src/core/options.js';
import { darwinPlatform } from '../src/core/platform/darwin.js';
import type { AskTool } from '../src/core/platform/HostPlatform.js';
import { linuxPlatform } from '../src/core/platform/linux.js';
import { win32Platform } from '../src/core/platform/win32.js';
import { host } from '../src/platform.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// #489: what a person does with their own mouse in a window of Chrome or Edge reaches no part of Waymark. Right before a tab
// is closed or taken over the system is asked whose window is in front, and when somebody last used the mouse or the keys.
const agent: Actor = { agent: 'codex', source: 'declared', session: 'window', transport: 'mcp-http' };
type Answer = { pid: number; title?: string; idleMs: number } | 'other' | 'unsaid' | undefined;
const system = host as unknown as { inFront(pids: readonly number[]): Promise<Answer> };
const real = system.inFront;
let h: PerceptionHarness, s: RuntimeState, front: Answer = 'other', asked = 0, pid = 0, keeper = 0;

before(async () => {
  system.inFront = async pids => { asked++; assert.ok(pids.includes(pid)); return front; };
  h = await perceptionHarness(({ url }) => ({ html: `<title>${decodeURIComponent(url.slice(1))}</title><body><h1>Reading matter</h1></body>` }));
  s = (h.runtime as unknown as { s: RuntimeState }).s;
  // The browser ends with its last tab, so one that no agent opened stays.
  keeper = (await h.open('/Home')).id;
});
after(async () => { system.inFront = real; await h.close(); });

/** Two tabs an agent opened in a browser with a window, some time ago. */
async function opened(names = ['Orders', 'Orders of last year']) {
  s.config.browser.headless = false;
  await new Promise(done => setTimeout(done, 1100)); // An answer serves everybody who asks within a second.
  asked = 0;
  const tabs: Array<{ id: number; page: Page }> = [];
  for (const name of names) {
    const { id } = await runAs(agent, () => h.runtime.tabs('new', undefined, `${h.base}/${encodeURIComponent(name)}`)) as { id: number }, page = await h.runtime.getPage(id);
    pid = browserPidOf(page.context())!;
    s.tabOwnership.get(id)!.lastUsed = Date.now() - 60 * 60_000;
    tabs.push({ id, page });
  }
  await new Promise(done => setTimeout(done, 60));
  return tabs;
}
const windowOf = (title: string, idleMs = 0): Answer => ({ pid, title: `${title} - Google Chrome`, idleMs });
async function closeAll() {
  const { closed, kept } = await runAs(agent, () => h.runtime.tabs('close', undefined, undefined, { filter: { idleMinutes: 0 } } as never)) as unknown as { closed: number[]; kept?: { user: number[] } };
  return { closed, theirs: kept?.user.filter(id => id !== keeper) };
}
const clean = async (tabs: Array<{ id: number }>) => { front = 'other'; for (const { id } of tabs) if (s.pages.has(id)) await h.runtime.tabs('close', id); };

test('a close by filter leaves the tab that a person is at, takes the others, and the list says whose it is', { timeout: 60_000 }, async () => {
  const [near, other] = await opened();
  front = windowOf('Orders');
  const done = await closeAll();
  assert.deepEqual([done.closed, done.theirs], [[other.id], [near.id]]);
  assert.equal(s.tabOwnership.get(near.id)?.touched, true);
  // From now on it is theirs, whatever is in front.
  front = 'other';
  assert.deepEqual((await closeAll()).theirs, [near.id]);
  await clean([near]);
});

test('a name that begins like another one names the longer one', { timeout: 60_000 }, async () => {
  const [short, long] = await opened();
  front = windowOf('Orders of last year');
  assert.deepEqual((await closeAll()).closed, [short.id]);
  await clean([long]);
});

test('a tab nobody is at goes as before: another program in front, or nobody there since it was opened', { timeout: 60_000 }, async () => {
  for (const answer of ['other', windowOf('Orders', 3_600_000)] as const) {
    const tabs = await opened();
    front = answer;
    assert.deepEqual((await closeAll()).closed, tabs.map(({ id }) => id), JSON.stringify(answer));
  }
});

test('where it is not clear which tab is meant, none goes, and none is called theirs', { timeout: 60_000 }, async () => {
  for (const answer of [windowOf('Settings'), undefined]) {
    const tabs = await opened();
    front = answer;
    assert.deepEqual((await closeAll()).closed, [], JSON.stringify(answer));
    assert.deepEqual(tabs.map(({ id }) => Boolean(s.tabOwnership.get(id)?.touched)), [false, false]);
    await clean(tabs);
  }
});

test('tidying up, memory pressure and a tab that is used again leave it alone too', { timeout: 90_000 }, async () => {
  const [near, other] = await opened();
  front = windowOf('Orders');
  // Another agent looks for a tab to go on in.
  const reused = await runAs({ ...agent, session: 'another' }, () => h.runtime.navigateAction(undefined, 'url', `${h.base}/next`, { reuseTab: true } as never)) as unknown as { page: number };
  assert.notEqual(reused.page, near.id);
  assert.equal(await parkSingleTab(s, near.id, undefined, () => true), undefined, 'it is not suspended');
  assert.ok(s.pages.has(near.id));
  await clean([near, other, { id: reused.page }]);

  const [seen, idle] = await opened();
  front = windowOf('Orders');
  const governor = new MemoryGovernor(s, { ...HYGIENE_DEFAULTS, idleProfileParkMs: 1 }, async () => [], { host: async () => ({ totalMb: 4000, availableMb: 500 }), trees: async roots => new Map(roots.map(root => [root.key, { memoryMb: 100, processes: 1 }])) }, undefined, false);
  // A page that is late with its answer about unsent input, as on a busy computer, stays for that run.
  const parked: number[] = [];
  for (let run = 0; run < 8 && s.pages.has(idle.id); run++) parked.push(...(await governor.tick('test'))?.parkedTabs ?? []);
  assert.deepEqual([parked.includes(idle.id), parked.includes(seen.id), s.pages.has(seen.id)], [true, false, true]);
  await clean([seen, idle]);
});

test('without a window, and where the system never says, nothing is asked', { timeout: 60_000 }, async () => {
  const hidden = await opened();
  s.config.browser.headless = true;
  front = windowOf('Orders');
  const all = (closed: number[], tabs: Array<{ id: number }>) => tabs.every(({ id }) => closed.includes(id));
  assert.ok(all((await closeAll()).closed, hidden));
  assert.equal(asked, 0);
  const tabs = await opened();
  front = 'unsaid';
  assert.ok(all((await closeAll()).closed, tabs));
  await new Promise(done => setTimeout(done, 1100));
  await opened(['Third']);
  await closeAll();
  assert.equal(asked, 0, 'once told, it does not ask again');
  (s.person as unknown as { unsaid: boolean }).unsaid = false;
  await clean([...hidden, ...tabs]);
});

test('each system says what is in front in its own words', async () => {
  const saying = (...answers: Array<string | Error>): AskTool & { calls: string[][] } => {
    const calls: string[][] = [];
    return Object.assign(async (file: string, args: string[]) => { calls.push([file, ...args]); const next = answers.shift()!; if (typeof next !== 'string') throw next; return next; }, { calls });
  };
  const late = Object.assign(new Error('timed out'), { killed: true }), missing = Object.assign(new Error('no such file'), { code: 'ENOENT' });
  const windows = (...answers: Array<string | Error>) => win32Platform(undefined, saying(...answers)).inFront([7, 9]), mac = (...answers: Array<string | Error>) => darwinPlatform(undefined, saying(...answers)).inFront([7, 9]);
  const json = Buffer.from(JSON.stringify({ pid: 7, idleMs: 1200, title: '订单 - Google Chrome' })).toString('base64');
  assert.deepEqual(await windows(`${json}\r\n`), { pid: 7, idleMs: 1200, title: '订单 - Google Chrome' });
  assert.deepEqual([await windows('other\r\n'), await windows('unsaid'), await windows('?'), await windows(late), await windows(missing)], ['other', 'unsaid', undefined, undefined, 'unsaid']);
  const idle = '    | |   "HIDIdleTime" = 2500000000\n';
  assert.deepEqual(await mac('ASN:0x0-0x1a01a:\n', '"pid"=9\n', idle), { pid: 9, idleMs: 2500 });
  assert.deepEqual([await mac('ASN:0x0-0x1a01a:\n', '"pid"=8\n'), await mac(''), await mac(late), await mac(missing)], ['other', 'unsaid', undefined, 'unsaid']);
  assert.equal(await linuxPlatform().inFront([7]), 'unsaid');
});

test('this Windows understands the question', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  // Whatever is in front here, it is none of a process that does not exist. An answer needs the calls to be defined.
  assert.equal(await win32Platform().inFront([1]), 'other');
});
