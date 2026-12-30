import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { assistantStandIn } from './fixtures/assistantStandIn.js';
import { startModelServer } from './fixtures/modelServer.js';
import { waymarkHarness } from './fixtures/waymarkServer.js';

// What a person does when something is in the way: whether the panel shows how things are, and what comes next.
const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(), 'waymark-assistant-next');
mkdirSync(out, { recursive: true });
const previous = process.env.WAYMARK_KEY_BACKEND;
process.env.WAYMARK_KEY_BACKEND = 'file';
const h = await waymarkHarness({ '/': '<title>shop</title><h1>Cups</h1>', '/account': '<title>account</title><h1>Sign in</h1>' }, config => { config.uiLanguage = 'zh-CN'; }, { humanHelp: () => undefined });
const provider = await startModelServer();
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
const problems: string[] = [];

async function open(url: string, width = 1440): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN' });
  page.setDefaultTimeout(12_000);
  page.on('pageerror', error => problems.push(String(error.stack)));
  await page.goto(`${url}/home`);
  await page.waitForSelector('.as-open');
  await page.keyboard.press('Control+j');
  return page;
}
const log = (page: Page) => page.locator('.as-log').innerText();
const send = async (page: Page, text: string) => { await page.fill('.as-write textarea', text); await page.keyboard.press('Enter'); };
const only = process.argv.slice(2);
async function scene(name: string, work: () => Promise<Page>): Promise<void> {
  if (only.length && !only.some(part => name.includes(part))) return;
  const page = await work().catch(async error => { for (const [i, one] of browser.contexts().flatMap(context => context.pages()).entries()) await one.screenshot({ path: join(out, `failed-${i}.png`) }); throw error; });
  await page.screenshot({ path: join(out, `${name.replace(/\W+/g, '-')}.png`) });
  await page.close();
  console.log(name, 'ok');
}

const PONG = { calls: [{ name: 'waymark_ping', input: { word: 'ping' } }] }, KEY = `sk-${'aB3dE5gH7jK9mN1p'.repeat(3)}`;
/** Nothing connected and nothing said yet, and a panel that is open. */
async function afresh(): Promise<Page> {
  provider.key = undefined;
  provider.list = { data: [{ id: 'one', created: 3 }, { id: 'two', created: 2 }] };
  provider.think(({ tools, body }) => tools.includes('waymark_ping') ? PONG : { text: `回答来自 ${String(body.model)}。` });
  const { connections, conversations } = (await h.api('/api/assistant')).body, person = { 'x-waymark-local-settings': 'console', 'content-type': 'application/json' };
  for (const [kind, list] of [['connections', connections], ['conversations', conversations]] as const) for (const { id } of list) await fetch(`${h.waymark}/api/assistant/${kind}/${id}`, { method: 'DELETE', headers: person, body: '{}' });
  return await open(h.waymark);
}
async function connected(key = KEY): Promise<Page> {
  const page = await afresh();
  await page.fill('[data-as=paste]', `${provider.url}/v1\n${key}`);
  await page.click('[data-as=connect]');
  await page.locator('.as-write textarea').waitFor();
  return page;
}
const chinese = async (page: Page, what: string) => { const text = await page.locator(what).first().innerText(); assert.ok(/[\u4e00-\u9fff]/.test(text) && !/[a-z]+ [a-z]+ [a-z]+/i.test(text), `not in the language of the page: ${text}`); return text; };

try {
  await scene('address: a wrong guess is corrected where it stands', async () => {
    const page = await afresh();
    await page.fill('[data-as=paste]', `sk-ant-api03-${'aB3dE5gH7jK9'.repeat(7)}`);
    await page.locator('.as-found', { hasText: 'Anthropic' }).waitFor();
    await page.locator('.as-page .rc-more > summary').click();
    await page.fill('[data-field=baseUrl]', 'my provider');
    await page.click('[data-as=connect]');
    await chinese(page, '.as-trouble');
    await page.fill('[data-field=baseUrl]', `${provider.url}/v1/chat/completions`);
    await page.click('[data-as=connect]');
    await page.locator('.as-write textarea').waitFor();
    // Later the same for a connection that is kept: its key goes nowhere else, and the page says so and has the field for it.
    await page.click('[data-as=model-menu]');
    await page.getByText('管理接上的模型…').click();
    await page.click('[data-as=connection-menu]');
    await page.getByText('修改…').click();
    await page.fill('[data-field=baseUrl]', 'https://elsewhere.example/v1');
    await page.click('[data-as=save-connection]');
    assert.match(await chinese(page, '.as-trouble'), /密钥再填一次/);
    assert.ok(await page.locator('[data-field=key]').isVisible());
    return page;
  });

  await scene('model: another one goes on with what the first one could not do', async () => {
    const page = await connected();
    provider.think(({ tools, body }) => tools.includes('waymark_ping') ? PONG : body.model === 'one' ? { error: { status: 402, body: { error: { message: 'Insufficient Balance' } } } } : { text: '价格没变。' });
    await send(page, '看看价格');
    await page.locator('section.as-trouble [data-do=model]').click();
    await page.getByText('换一个模型…').click();
    await page.click('[data-as=model][data-model=two]');
    await page.locator('.as-log').getByText('价格没变。').waitFor();
    assert.match(await log(page), /换成了 two/);
    return page;
  });

  await scene('key: a new one goes on with what the old one could not do, also for a program on this computer', async () => {
    const page = await connected();
    provider.key = `${KEY}9Zz`;
    await send(page, '看看价格');
    await page.locator('section.as-trouble [data-do=edit]').click();
    await page.fill('[data-field=key]', provider.key);
    await page.click('[data-as=save-connection]');
    await page.locator('.as-log').getByText('回答来自 one。').waitFor();
    return page;
  });

  await scene('removed: a conversation whose connection is gone says so and goes on with another', async () => {
    const page = await connected();
    await send(page, '第一句');
    await page.locator('.as-log').getByText('回答来自 one。').waitFor();
    const { connections: [first] } = (await h.api('/api/assistant')).body;
    await h.api('/api/assistant/connections', { baseUrl: `${provider.url}/v1`, key: `${KEY}2`, model: 'two', name: 'Second' });
    await page.request.delete(`${h.waymark}/api/assistant/connections/${first.id}`, { headers: { 'x-waymark-local-settings': 'console' }, data: {} });
    await page.reload();
    await send(page, '第二句');
    assert.match(await page.locator('section.as-trouble').innerText(), /连接已经移除/);
    await page.locator('section.as-trouble [data-do=model]').click();
    await page.getByText('Second · two').click();
    await page.locator('.as-log').getByText('回答来自 two。').waitFor();
    return page;
  });

  await scene('twice: a double press on an example starts one conversation', async () => {
    const page = await connected();
    await page.locator('[data-as=example]').first().dblclick();
    await page.locator('.as-log').getByText('回答来自 one。').waitFor();
    assert.equal((await h.api('/api/assistant')).body.conversations.length, 1);
    return page;
  });

  await scene('tabs: a page that was opened is there for the next sentence, and for the person to sign in on', async () => {
    const page = await connected(), seen: string[] = [];
    const allow = async () => { await page.locator('.cf-acts:not([aria-disabled]) [data-as=allow]').click(); };
    provider.next({ calls: [{ name: 'navigate', input: { url: `${h.base}/account`, newTab: true } }] }, { text: '打开了。' });
    await send(page, '打开我的账号页');
    await allow();
    await page.locator('.as-log').getByText('打开了。').waitFor();
    const tabs = async () => (await h.api('/api/tabs')).body.tabs.filter(({ url }: { url: string }) => url.startsWith(h.base));
    const [tab] = await tabs();
    assert.ok(tab, 'the page is still open once the turn has ended');
    assert.equal(h.runtime.tasks!.active().length, 0, 'and nothing is said to be at work');
    provider.think(({ results, said }) => { seen.push(...results); return /this is done/.test(said) ? { text: '登录好了，接着做。' } : { text: '请先登录。' }; });
    provider.next({ calls: [{ name: 'request_human_help', input: { kind: 'login', reason: '请在这个网页上登录', page: tab.id ?? tab.page } }] });
    await send(page, '看看我的订单');
    await allow();
    await page.locator('.as-ask', { hasText: '请在这个网页上登录' }).waitFor();
    assert.ok(!/PAGE_CLOSED|Unknown or closed/.test(seen.join()), seen.join());
    await page.locator('.as-log').getByText('请先登录。').waitFor();
    assert.equal((await tabs()).length, 1, 'the person needs it now');
    await page.screenshot({ path: join(out, 'help.png') });
    await page.locator('.cf-acts:not([aria-disabled]) [data-as=allow]').click();
    await page.locator('.as-log').getByText('登录好了，接着做。').waitFor();
    assert.equal(h.runtime.humanHelp!.list().filter(({ status }) => status === 'pending').length, 0);
    return page;
  });

  await scene('restart: what was lost at an end without a goodbye does not stay on the page', async () => {
    const server = await assistantStandIn(h.waymark, [[/^Tell/, async tell => { await tell.say('one two three four five six seven eight nine ten', 40); }]], 'zh-CN');
    server.state.connections.push({ id: 'k_1', name: 'DeepSeek', provider: 'deepseek', model: 'smart-4', baseUrl: 'https://api.deepseek.com', headers: [] });
    server.state.current = { connection: 'k_1', model: 'smart-4' };
    const page = await open(server.url);
    await send(page, 'Tell me');
    await page.getByText('seven eight').waitFor();
    // Back to what was on the disk two seconds ago, with fewer numbers, and said to have ended.
    const [talk] = server.state.talks.values();
    talk.stopped = true;
    await server.away(300);
    Object.assign(talk, { parts: [talk.parts[0], { id: 'p_9', kind: 'trouble', turn: 1, at: talk.parts[0].at, seq: 3, reason: 'RESTARTED', message: '', provider: '', helps: [{ do: 'again' }] }], seq: 3 });
    talk.conversation.state = 'trouble';
    server.state.epoch = 'second';
    await page.locator('section.as-trouble [data-do=again]').waitFor();
    assert.ok(!(await log(page)).includes('one two'), 'what was not kept is not shown as if it were');
    await page.locator('section.as-trouble [data-do=again]').click();
    await page.locator('.as-log').getByText('OK.').waitFor();
    await server.close();
    return page;
  });
} finally {
  await browser.close();
  await h.close();
  await provider.close();
  if (previous === undefined) delete process.env.WAYMARK_KEY_BACKEND; else process.env.WAYMARK_KEY_BACKEND = previous;
}
assert.deepEqual(problems, []);
