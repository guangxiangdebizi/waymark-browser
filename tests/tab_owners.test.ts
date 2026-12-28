import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { workingTask } from '../src/browser/hygiene/leases.js';
import type { TaskStore } from '../src/tasks/TaskStore.js';
import { accessServer } from './fixtures/accessServer.js';

// Z10: a tab stays its owner's while the owner can come back to it. A terminal in a page works on while its agent waits,
// and after a quarter of an hour without a call its task is only "idle".
type Server = Awaited<ReturnType<typeof accessServer>>;
interface Agent { call(tool: string, args: object): Promise<any>; taskId(): Promise<string>; leave(): Promise<void> }

async function agent(s: Server, name: string, job?: string): Promise<Agent> {
  const client = new Client({ name, version: '1' }), transport = new StreamableHTTPClientTransport(new URL(`${s.base}/mcp${job ? `?job=${job}` : ''}`));
  await client.connect(transport);
  const call = async (tool: string, args: object) => {
    const { content, isError } = await client.callTool({ name: tool, arguments: { ...args } }) as { content: Array<{ text: string }>; isError?: boolean };
    const text = content[0].text, value = JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_')));
    return isError ? { ...value, refused: true } : value;
  };
  return { call, taskId: async () => (await call('tabs', { action: 'list' })).taskId, leave: async () => { await transport.terminateSession(); await client.close(); } };
}
const withServer = (name: string, work: (s: Server, tasks: TaskStore, open: () => number[]) => Promise<void>) => test(name, async () => {
  const s = await accessServer();
  try { await work(s, s.runtime.tasks as TaskStore, () => [...(s.runtime as any).s.pages].filter(([, page]) => !page.isClosed()).map(([id]) => id)); }
  finally { await s.close(); }
});
/** A call of a script that gives no name and opens a connection for each call. */
const nameless = async (s: Server, args: object): Promise<any> => await (await s.call(undefined, 'tabs', { ...args }, { 'x-waymark-client': '', 'x-waymark-session': '', connection: 'close' })).value;

withServer('a tab whose task is quiet or at work is not closed by another agent, by number or as "idle"; its owner goes on with it', async (s, tasks, open) => {
  const terminal = await agent(s, 'codex'), other = await agent(s, 'claude-code');
  const { id } = await terminal.call('tabs', { action: 'new', url: 'https://terminal.test/' });
  const { id: persons } = (await s.send('/api/profiles/work/open-tab', { headers: { 'x-waymark-local-settings': 'console' }, body: { url: 'https://mine.test/' } })).body as { id: number };
  const own = (await other.call('tabs', { action: 'new', url: 'https://other.test/' })).id;
  for (const quiet of [false, true]) {
    if (quiet) tasks.finish(await terminal.taskId(), 'idle');
    const refused = await other.call('tabs', { action: 'close', page: id });
    assert.deepEqual([refused.refused, refused.code, refused.page], [true, 'TAB_OWNED_BY_OTHER_TASK', id], JSON.stringify(refused));
    assert.match(refused.hint, /"task": "mine"/);
    assert.ok(open().includes(id));
  }
  tasks.finish((await tasks.active().find(task => task.client.kind === 'codex'))?.id ?? '', 'idle');
  // Tidying: "idle" is true of the terminal and of the person's tab as well.
  const swept = await other.call('tabs', { action: 'close', filter: { idleMinutes: 0 } });
  assert.deepEqual([swept.closed, swept.errors, swept.kept], [[own], [], { otherTasks: [id], user: [persons] }]);
  assert.deepEqual(open().filter(page => [id, persons, own].includes(page)), [id, persons]);
  assert.ok((await terminal.call('tabs', { action: 'list' })).mine.some((tab: { id: number }) => tab.id === id), 'the terminal is still its agent\'s');

  // Its session is over: nobody comes back to the tab, so it may go.
  const { id: left } = await terminal.call('tabs', { action: 'new', url: 'https://left.test/' });
  const task = await terminal.taskId();
  tasks.finish(task, 'idle');
  await terminal.leave();
  for (const page of [id, left]) if (open().includes(page)) assert.equal((await other.call('tabs', { action: 'close', page })).closed, page);
  await other.leave();
});

withServer('a person closes any tab; scripts without a name go on closing what they opened; a job is known by its name for a day', async (s, tasks, open) => {
  const terminal = await agent(s, 'codex');
  const { id } = await terminal.call('tabs', { action: 'new', url: 'https://terminal.test/' });
  const closed = await s.send('/api/tabs/close', { headers: { 'x-waymark-local-settings': 'console' }, body: { ids: [id], anyway: true } });
  assert.equal(closed.status, 200, closed.text);
  assert.equal(open().includes(id), false);
  await terminal.leave();

  const { id: script } = await nameless(s, { action: 'new', url: 'https://script.test/' });
  const done = await nameless(s, { action: 'close', page: script });
  assert.equal(done.closed, script, JSON.stringify(done));

  const nightly = await agent(s, 'codex', 'nightly'), weekly = await agent(s, 'codex', 'weekly');
  const { id: report } = await nightly.call('tabs', { action: 'new', url: 'https://report.test/' }), job = tasks.get(await nightly.taskId())!;
  await nightly.leave();
  tasks.finish(job.id, 'idle');
  assert.equal((await weekly.call('tabs', { action: 'close', page: report })).code, 'TAB_OWNED_BY_OTHER_TASK', 'the same program under another job name is another agent');
  job.endedAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
  assert.equal((await weekly.call('tabs', { action: 'close', page: report })).closed, report);
  await weekly.leave();
});

withServer('taking up a tab with reuseTab, making room and changing the account leave the page of a waiting agent alone', async (s, tasks, open) => {
  const terminal = await agent(s, 'codex'), other = await agent(s, 'claude-code');
  const { id } = await terminal.call('tabs', { action: 'new', url: 'https://terminal.test/', profile: 'work' });
  const task = await terminal.taskId();
  tasks.finish(task, 'idle');
  const used = await other.call('navigate', { profile: 'work', reuseTab: true, url: 'https://other.test/' });
  assert.notEqual(used.page ?? used.pageId, id, JSON.stringify(used));
  assert.equal((s.runtime as any).s.pages.get(id).url(), 'https://terminal.test/');

  s.config.browser.hygiene = { ...s.config.browser.hygiene, maxTabsPerProfile: 1 };
  (s.runtime as any).s.tabOwnership.get(id).lastUsed = 0;
  (s.runtime as any).s.observedAt.delete(id);
  await other.call('tabs', { action: 'new', url: 'https://third.test/', profile: 'work' });
  assert.ok(open().includes(id), 'making room for one agent does not take the page of another');

  // Parking its account and giving it another exit ask the same (ProfileUpdate.ts); memory running short does not.
  const state = (s.runtime as any).s;
  assert.deepEqual([workingTask(state, id, { quiet: true })?.id, workingTask(state, id)], [task, undefined]);
  // Left behind by a session that is over: it is taken up, as before (#20).
  await terminal.leave();
  s.config.browser.hygiene = { ...s.config.browser.hygiene, maxTabsPerProfile: 0 };
  const third = await agent(s, 'cursor');
  const adopted = await third.call('navigate', { profile: 'work', reuseTab: true, url: 'https://again.test/' });
  assert.equal(adopted.page ?? adopted.pageId ?? adopted.id, id, JSON.stringify(adopted));
  for (const one of [other, third]) await one.leave();
});
