import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import test, { after } from 'node:test';
import { belongTogether, programOf, stillRuns, thisComputer } from '../src/core/callers.js';
import { CurrentTabs } from '../src/browser/session/CurrentTabs.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { accessServer } from './fixtures/accessServer.js';

// #319 #374: the command line says which program runs it. A terminal that is gone needs its tabs no more, and two
// programs that share one session each mean the tab they used themselves.
const started: ChildProcess[] = [];
/** A program that stays, like a terminal or a script at work. */
const program = async () => {
  const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(child);
  await new Promise(ready => child.stdout!.once('data', ready));
  return child;
};
const end = async (child: ChildProcess) => { const gone = new Promise(done => child.once('exit', done)); child.kill(); await gone; };
after(async () => { for (const child of started) if (child.exitCode === null && child.signalCode === null) await end(child); });
const says = (pid: number, ...above: number[]) => `${[pid, ...above].join('.')}@${thisComputer()}`;

test('the numbers of a caller count on their own computer only', () => {
  assert.deepEqual(programOf(says(7, 5, 3)), { pid: 7, above: [5, 3] });
  for (const other of [undefined, '', '7', '7@win32/000000000000', `7.x@${thisComputer()}`, `0@${thisComputer()}`, `-1@${thisComputer()}`]) assert.equal(programOf(other), undefined, String(other));
  assert.equal(stillRuns(process.pid), true);
  assert.equal(belongTogether({ pid: 7, above: [5] }, { pid: 5, above: [] }), true);
  assert.equal(belongTogether({ pid: 7, above: [5] }, { pid: 8, above: [5] }), false, 'two commands of one agent are not one program');
});

test('the current tab: its own for each program, the last one of the session when nobody else is at work', () => {
  const running = new Set([1, 2, 3]), tabs = new CurrentTabs(pid => running.has(pid));
  const as = <T>(pid: number | undefined, work: () => T, above: number[] = []) => runAs({ agent: 'x', source: 'declared', transport: 'cli', ...(pid ? { program: { pid, above } } : {}) } as Actor, work);
  as(1, () => tabs.set('k', 11));
  as(2, () => tabs.set('k', 22));
  assert.deepEqual([as(1, () => tabs.meant('k')), as(2, () => tabs.meant('k'))], [{ page: 11 }, { page: 22 }]);
  assert.deepEqual(as(3, () => tabs.meant('k')), { others: [11, 22] }, 'it has none, and nobody can say which is meant');
  assert.deepEqual(as(3, () => tabs.meant('k'), [1]), { page: 11 }, 'what a script starts goes on with its tab');
  assert.deepEqual(as(undefined, () => tabs.meant('k')), { page: 22 }, 'a caller that does not say who it is: as before');
  running.delete(2);
  assert.deepEqual(as(3, () => tabs.meant('k')), { page: 22 }, 'one after the other is one caller');
  as(3, () => tabs.set('k', 33));
  assert.deepEqual([as(3, () => tabs.meant('k')), as(1, () => tabs.meant('k')), tabs.get('k')], [{ page: 33 }, { page: 11 }, 33]);
  as(1, () => tabs.forget(11, 'k'));
  assert.deepEqual(as(1, () => tabs.meant('k')), { others: [33] });
  tabs.delete('k');
  assert.deepEqual(as(1, () => tabs.meant('k')), { page: undefined });
});

const cli = (pid: number, session?: string) => ({ 'x-waymark-client': 'cli/0', 'x-waymark-session': session ?? `terminal-${pid}-1`, 'x-waymark-process': says(pid), ...(session ? { 'x-waymark-session-source': 'declared' } : {}), connection: 'close' });
const asks = async (s: Awaited<ReturnType<typeof accessServer>>, tool: string, args: object, headers: Record<string, string>): Promise<any> => await (await s.call(undefined, tool, { ...args }, headers)).value;

test('#319 tabs of a terminal belong to it while it runs, and to nobody afterwards', async () => {
  const s = await accessServer(), [one, two] = await Promise.all([program(), program()]);
  try {
    const mine = [];
    for (let i = 0; i < 3; i++) mine.push((await asks(s, 'tabs', { action: 'new', url: `https://daily.test/${i}` }, cli(one.pid!))).id);
    assert.deepEqual((await asks(s, 'tabs', { action: 'list' }, cli(one.pid!))).mine.map((tab: { id: number }) => tab.id), mine);
    assert.equal((await asks(s, 'tabs', { action: 'close', page: mine[0] }, cli(one.pid!))).closed, mine[0]);
    const refused = await asks(s, 'tabs', { action: 'close', page: mine[1] }, cli(two.pid!));
    assert.equal(refused.code, 'TAB_OWNED_BY_OTHER_TASK', JSON.stringify(refused));
    assert.match(refused.hint, /WAYMARK_SESSION/);
    await end(one);
    assert.equal((await asks(s, 'tabs', { action: 'close', page: mine[1] }, cli(two.pid!))).closed, mine[1]);

    // A name that was given can come back with another program: it stays the owner.
    const named = (await asks(s, 'tabs', { action: 'new', url: 'https://named.test/' }, cli(two.pid!, 'daily'))).id;
    await end(two);
    const third = await program();
    assert.equal((await asks(s, 'tabs', { action: 'close', page: named }, cli(third.pid!))).code, 'TAB_OWNED_BY_OTHER_TASK');
    assert.equal((await asks(s, 'tabs', { action: 'close', page: named }, cli(third.pid!, 'daily'))).closed, named);
  } finally { await s.close(); }
});

test('#374 two programs of one session: each means its own tab, a third one is asked which', async () => {
  const s = await accessServer(), [one, two, three] = await Promise.all([program(), program(), program()]);
  const go = (child: ChildProcess) => (tool: string, args: object) => asks(s, tool, args, cli(child.pid!, 'shared'));
  try {
    const a = (await go(one)('tabs', { action: 'new', url: 'https://a.test/' })).id, b = (await go(two)('tabs', { action: 'new', url: 'https://b.test/' })).id;
    const went = [await go(one)('navigate', { url: 'https://a.test/2' }), await go(two)('navigate', { url: 'https://b.test/2' })];
    assert.deepEqual(went.map(reply => reply.page ?? reply.pageId), [a, b], JSON.stringify(went));
    const asked = await go(three)('navigate', { action: 'reload' });
    assert.equal(asked.code, 'PAGE_REQUIRED', JSON.stringify(asked));
    assert.match(asked.error, /several programs.*--session/s);
    assert.deepEqual(asked.tabs.filter((tab: { yours?: true }) => tab.yours).map((tab: { id: number }) => tab.id), [a, b]);
  } finally { await s.close(); }
});

/** An MCP client with a session of its own at an address. */
const client = async (s: Awaited<ReturnType<typeof accessServer>>, address: string, name: string) => {
  const post = (body: object, id?: string) => s.send(address, { headers: { accept: 'application/json, text/event-stream', ...(id ? { 'mcp-session-id': id, 'mcp-protocol-version': '2025-06-18' } : {}) }, body: { jsonrpc: '2.0', ...body } });
  const id = (await post({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } } })).headers.get('mcp-session-id')!;
  await post({ method: 'notifications/initialized' }, id);
  return async (tool: string, args: object = {}): Promise<any> => {
    const { text } = (await post({ id: 2, method: 'tools/call', params: { name: tool, arguments: args } }, id)).body.result.content[0];
    return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_')));
  };
};

test('a caller goes by the name and the window it gives, in its answers and in the agent manager', async () => {
  const s = await accessServer();
  const as = (session: string, agent?: string, source = 'declared', window?: string) => ({ ...cli(process.pid, session), ...(agent ? { 'x-waymark-agent': agent, 'x-waymark-agent-source': source } : {}), ...(window ? { 'x-waymark-window': window } : {}) });
  const names = ({ agent, identifiedBy, window }: { agent: string; identifiedBy: string; window?: string }) => [agent, identifiedBy, window];
  try {
    const codex = await asks(s, 'whoami', {}, as('a', 'codex', 'declared', 'codex #2'));
    assert.deepEqual([...names(codex), codex.client.name, codex.hint], ['codex', 'declared', 'codex #2', 'waymark-cli', undefined], '--agent and --window');
    assert.deepEqual(names(await asks(s, 'whoami', {}, as('b', 'claude-code', 'env'))), ['claude-code', 'env', undefined], 'the marker of its environment');
    // What a person may do does not come with a name.
    for (const source of ['tty', 'declared']) assert.equal((await asks(s, 'whoami', {}, as('c', 'human', source))).agent, 'waymark-cli', source);
    const nobody = await asks(s, 'whoami', {}, as('d'));
    assert.equal(nobody.agent, 'waymark-cli');
    assert.match(nobody.hint, /--agent NAME.*over SSH/s, 'it hears how to say who it is (#15)');

    const nightly = await client(s, '/mcp?agent=nightly&window=main', 'my-script');
    assert.deepEqual(names(await nightly('whoami')), ['nightly', 'declared', 'main'], 'in the address');
    await nightly('name_session', { name: 'Report', window: 'W2' });
    assert.deepEqual(names(await nightly('whoami')), ['nightly', 'declared', 'W2'], 'said later about this session');
    assert.deepEqual(names(await (await client(s, '/mcp', 'my-script'))('whoami')), ['my-script', 'mcp-client', undefined]);

    // Two agents that work under one session have one set of tabs, whatever each is called.
    const { id } = await asks(s, 'tabs', { action: 'new', url: 'https://a.test/' }, as('shared', 'codex'));
    const { mine } = await asks(s, 'tabs', { action: 'list' }, as('shared', 'claude-code'));
    assert.deepEqual(mine.map((tab: { id: number; openedBy: { agent: string } }) => [tab.id, tab.openedBy.agent]), [[id, 'codex']]);

    const { agents } = (await s.send('/api/agents?days=1')).body as { agents: Array<{ agent: string; sessions: Array<{ window?: string }> }> };
    assert.deepEqual(Object.fromEntries(agents.map(({ agent, sessions }) => [agent, sessions.map(session => session.window ?? '').sort()])),
      { codex: ['', 'codex #2'], 'claude-code': [''], nightly: ['main'], 'my-script': [''], 'waymark-cli': ['', ''] });
  } finally { await s.close(); }
});
