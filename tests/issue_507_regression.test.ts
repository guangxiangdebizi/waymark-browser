import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { eventually, waymarkHarness } from './fixtures/waymarkServer.js';

// #507: with "AIs may only use their own tabs" on, the network record was empty for the person at this computer as well.
// Everybody asks here for the same record: a person, agents over MCP and by the command line, and an access token.
const python = process.env.WAYMARK_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
/** What an agent's shell sets; this test may run in one. */
const MARKERS = /^(?:CLAUDE|CODEX_|WORKBUDDY_|CODEBUDDY_|GEMINI_CLI|CURSOR_|OPENCODE|QWEN_CODE|AI_AGENT$|WAYMARK_)/;
const TTY = { 'x-waymark-client': 'cli/1', 'x-waymark-agent': 'human', 'x-waymark-agent-source': 'tty', 'x-waymark-session': 'terminal-1' };
const AGENT = { 'x-waymark-client': 'cli/1', 'x-waymark-agent': 'codex', 'x-waymark-agent-source': 'env', 'x-waymark-session': 'nothing-yet' };

test('#507 where AIs keep to their own tabs a person reads the whole record, and an agent its own and how much more there is', { timeout: 240_000 }, async t => {
  const page = (name: string) => `<title>${name}</title><h1>${name}</h1><a id=more target=_blank href=/more>More</a><script>fetch('/${name}/data').then(() => fetch('/${name}/no'))</script>`;
  const h = await waymarkHarness(({ url }) => { const [, name, part] = url.split(/[/?]/); return part === 'data' ? { json: { name } } : part === 'no' ? { json: { error: 'no' }, status: 403 } : name === 'favicon.ico' ? { json: {} } : { html: page(name) }; },
    config => { config.taskSettings = { ...config.taskSettings!, forbidCrossTask: true, tidyOnFinish: false }; });
  t.after(() => h.close());
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !MARKERS.test(key)));
  const waymark = async (...words: string[]): Promise<any> => JSON.parse((await promisify(execFile)(python, ['-m', 'waymark_browser', '--url', h.waymark, '--json', ...words],
    { env: { ...env, PYTHONPATH: resolve('cli/src'), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' }, windowsHide: true, encoding: 'utf8' })).stdout);
  const byCommand = ['--agent', 'codex', '--session', 'shell'], ask = async (body: object, headers?: Record<string, string>) => (await h.api('/api/requests', body, headers)).body;
  /** `/first /first/data …`, without the icon the browser asks for by itself. */
  const paths = (found: any): string[] => found.requests.map((row: { url: string }) => new URL(row.url).pathname).filter((path: string) => path !== '/favicon.ico').sort();
  const ofPage = (name: string) => [`/${name}`, `/${name}/data`, `/${name}/no`];

  /** The full list has the older `audit`, which knows nothing of the record. */
  const reads = async (name: string, headers = {}) => { const agent = await h.agent(name, { 'x-waymark-tool-profile': 'extended', ...headers }); await agent.call('discover', { name: 'audit', load: true }); return agent; };
  const first = await reads('claude-code'), second = await reads('gemini-cli');
  for (const [agent, name] of [[first, 'first'], [second, 'second']] as const) { const opened = await agent.call('tabs', { action: 'new', url: `${h.base}/${name}` }); assert.ok(opened.ok, opened.text); }
  // A tab that a click opens has an owner only when the click is over.
  const clicked = await second.call('act', { kind: 'click', selector: '#more' });
  assert.ok(clicked.ok, clicked.text);
  await waymark(...byCommand, 'open', `${h.base}/third`);
  const own = await h.api('/api/profiles/default/open-tab', { url: `${h.base}/mine` });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  const everything = ['first', 'mine', 'more', 'second', 'third'].flatMap(ofPage);

  await t.test('a person sees every request, in the console, at a terminal and through a program that says nothing of itself', async () => {
    const seen = await eventually(async () => { const found = await ask({ action: 'requests' }); return found.requests && paths(found).length >= everything.length ? found : undefined; }, 'every request in the console');
    assert.deepEqual(paths(seen), everything);
    for (const found of [await ask({ action: 'requests' }, TTY), await ask({ action: 'requests' }, {}), await waymark('requests')]) {
      assert.deepEqual(paths(found), everything);
      assert.equal(found.hidden, undefined, 'nothing is left out, so nothing is said of it');
    }
    const refused = seen.requests.find((row: { url: string }) => row.url.endsWith('/second/no'));
    assert.equal((await waymark('requests', 'show', refused.id)).answer.text, '{"error":"no"}');
    assert.equal((await waymark('requests', 'export')).requests, seen.total);
    assert.ok((await waymark('requests', 'site', '127.0.0.1')).site);
  });

  const all = await ask({ action: 'requests' }), idOf = (path: string) => all.requests.find((row: { url: string }) => new URL(row.url).pathname === path).id;
  await t.test('an agent sees the requests of its own tabs, and is told how many there are beside them and why', async () => {
    for (const [names, answer] of [[['first'], (await first.call('audit', { action: 'requests' })).data], [['more', 'second'], (await second.call('audit', { action: 'requests' })).data], [['third'], await waymark(...byCommand, 'requests')]] as const) {
      assert.deepEqual(paths(answer), names.flatMap(ofPage));
      assert.equal(answer.total + answer.hidden.requests, all.total, `${names}: what it sees and what it is told of are all there is`);
      assert.match(answer.hidden.why, /AIs may only use their own tabs/);
    }
    // Only what the question was about is counted.
    const refused = (await first.call('audit', { action: 'requests', url: '/no', refused: true })).data;
    assert.deepEqual([refused.total, refused.hidden.requests], [1, 4]);
    assert.equal((await first.call('audit', { action: 'requests', url: '/first/' })).data.hidden, undefined);
    // One that has no task here gets none, and hears how to have one with its other connections.
    const nobody = await ask({ action: 'requests' }, AGENT);
    assert.deepEqual([nobody.total, nobody.hidden.requests], [0, all.total]);
    assert.match(nobody.hidden.why, /--job/);
  });

  await t.test('what an agent may not read is not said to be missing', async () => {
    const other = await first.call('audit', { action: 'request', id: idOf('/second/no') });
    assert.equal(other.ok, false);
    assert.match(other.text, /AIs may only use their own tabs/);
    assert.doesNotMatch(other.text, /There is no request|second/);
    assert.equal((await first.call('audit', { action: 'request', id: idOf('/first/no') })).data.answer.text, '{"error":"no"}');
    assert.match((await first.call('audit', { action: 'request', id: 'n20200101-000000-1-1-1' })).text, /There is no request/);
    const site = (await first.call('audit', { action: 'site', url: '127.0.0.1' })).data, har = (await first.call('audit', { action: 'har' })).data;
    for (const found of [site, har]) assert.match(found.hidden.why, /AIs may only use their own tabs/);
    const written = readFileSync(har.file, 'utf8');
    assert.ok(written.includes('/first/data') && !/\/(?:second|more|third|mine)\b/.test(written), 'a file has only what the agent may read');
    const none = await h.api('/api/requests', { action: 'har' }, AGENT);
    assert.equal(none.status, 400);
    assert.match(none.body.error, /AIs may only use their own tabs/);
  });

  await t.test('an access token gets what it got before: nothing over HTTP, whoever it says it is, and no word of the rest', async () => {
    for (const profiles of ['*', ['default']]) {
      const { token } = (await h.api('/api/tokens', { scopes: ['read', 'act'], profiles })).body, bearer = { authorization: `Bearer ${token}` };
      for (const said of [{}, TTY, { ...AGENT, 'x-waymark-session': 'shell' }, { 'x-waymark-local-settings': 'console' }]) assert.deepEqual(await ask({ action: 'requests' }, { ...bearer, ...said }), { total: 0, refused: 0, visits: [], requests: [] });
      const { error } = await ask({ action: 'request', id: idOf('/first/no') }, bearer);
      assert.match(error, /There is no request/);
      const agent = await reads('cursor', bearer), { data } = await agent.call('audit', { action: 'requests' });
      assert.deepEqual([data.total, data.hidden], [0, undefined]);
    }
  });

  await t.test('the page of a task shows a person its requests; an agent gets those of its own task (b79)', async () => {
    const { tasks } = (await h.api('/api/tasks')).body as { tasks: Array<{ id: string; client: { kind: string } }> }, taskOf = (kind: string) => tasks.find(task => task.client.kind === kind)!.id;
    const steps = async (task: string, headers?: Record<string, string>) => await ask({ action: 'steps', task }, headers), sum = (found: any) => Object.values(found.steps as Record<string, { requests: number }>).reduce((all, { requests }) => all + requests, 0);
    const shown = await steps(taskOf('claude-code'));
    assert.deepEqual([sum(shown), shown.hidden], [3, undefined]);
    const [step] = Object.keys(shown.steps), { requests } = await ask({ action: 'steps', task: taskOf('claude-code'), step });
    assert.deepEqual(requests.map((row: { url: string }) => new URL(row.url).pathname).sort(), ofPage('first'));

    const shell = { ...AGENT, 'x-waymark-session': 'shell' }, mine = await steps(taskOf('cli'), shell);
    assert.deepEqual([sum(mine), mine.hidden], [3, undefined]);
    const other = await steps(taskOf('claude-code'), shell), one = await ask({ action: 'steps', task: taskOf('claude-code'), step }, shell);
    assert.deepEqual([other.steps, other.hidden.requests], [{}, 3]);
    assert.deepEqual([one.requests, one.apart, one.files, one.hidden.requests], [[], [], 0, 3]);
    assert.match(one.hidden.why, /AIs may only use their own tabs/);
    const { token } = (await h.api('/api/tokens', { scopes: ['read'], profiles: '*' })).body;
    assert.deepEqual(await steps(taskOf('claude-code'), { authorization: `Bearer ${token}` }), { steps: {} });
  });

  await t.test('with the setting off nothing is kept from anybody, as before', async () => {
    h.config.taskSettings!.forbidCrossTask = false;
    for (const found of [await ask({ action: 'requests' }), await waymark(...byCommand, 'requests'), (await first.call('audit', { action: 'requests' })).data]) assert.deepEqual([found.total, found.hidden], [all.total, undefined]);
  });
});
