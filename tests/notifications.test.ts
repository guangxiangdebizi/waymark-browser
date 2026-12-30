import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Notifier } from '../src/capabilities/notifier.js';
import { formatOf, WEBHOOK_FORMATS } from '../src/capabilities/webhookFormats.js';
import { WebhookNotifier } from '../src/capabilities/providers/WebhookNotifier.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadPlugins } from '../src/capabilities/plugins.js';
import { fitsSlot } from '../src/capabilities/slots.js';
import { loadConfig } from '../src/config.js';
import { channelProblem, notificationSettings, type Notice, type NotificationChannel } from '../src/core/notifications.js';
import { isPrivateAddress } from '../src/core/privateAddress.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { plaintextSecrets } from '../src/core/secrets/settingsSecrets.js';
import { createTranslator } from '../src/i18n.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { Notifications, type NotificationServices } from '../src/tasks/Notifications.js';
import { accessServer } from './fixtures/accessServer.js';
import { fakeSecretStore } from './fixtures/secretStores.js';

// #111: messages to people elsewhere. Metadata only, to checked addresses, once for each trouble.

interface Seen { path: string; query: URLSearchParams; headers: IncomingHttpHeaders; body: any; raw: string }
/** A chat service on this computer that notes what it is sent and answers what the test wants. */
async function service(t: TestContext, reply: (seen: Seen) => { status?: number; body?: string; headers?: Record<string, string> } = () => ({ body: 'ok' })) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x'), raw = Buffer.concat(chunks).toString('utf8');
      seen.push({ path: url.pathname, query: url.searchParams, headers: req.headers, raw, body: raw ? JSON.parse(raw) : undefined });
      const { status = 200, body = '', headers = {} } = reply(seen.at(-1)!);
      res.writeHead(status, headers).end(body);
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}
const notice: Notice = { title: 'Waymark: AI is waiting', lines: ['Buy tea · example.com: sign-in needed'], link: 'http://127.0.0.1:9510/copilot/3', urgent: true, facts: [{ event: 'human_help', at: '2026-12-24T01:00:00.000Z' }] };
const NOW = 1_600_000_000_123;
const channel = (more: Partial<NotificationChannel>): NotificationChannel => ({ name: 'c', url: 'https://example.com/hook', ...more });
const local = (url: string, more: Partial<NotificationChannel> = {}) => channel({ url, allowPrivateHosts: true, ...more });
const notifier = new WebhookNotifier(undefined, () => NOW);
const whole = `${notice.title}\n${notice.lines[0]}\n${notice.link}`;

test('each service gets the body it wants, signed where it signs', async t => {
  const { seen, url } = await service(t, ({ path }) => ({ body: path === '/bark' ? '{"code":200}' : path === '/plain' ? 'ok' : '{"errcode":0,"code":0}' }));
  const send = async (type: string, path = '/hook?access_token=T', secret?: string) => { assert.deepEqual(await notifier.notify(notice, local(url + path, { type, secret })), { ok: true, status: 200 }, type); return seen.at(-1)!; };

  const feishu = await send('feishu', '/hook', 's3cret');
  assert.deepEqual(feishu.body, { timestamp: '1600000000', sign: createHmac('sha256', '1600000000\ns3cret').digest('base64'), msg_type: 'text', content: { text: whole } });

  const ding = await send('dingtalk', undefined, 'SECabc');
  assert.equal(ding.query.get('access_token'), 'T');
  assert.deepEqual([ding.query.get('timestamp'), ding.query.get('sign')], [String(NOW), createHmac('sha256', 'SECabc').update(`${NOW}\nSECabc`).digest('base64')]);
  assert.deepEqual(ding.body, { msgtype: 'text', text: { content: whole }, at: { isAtAll: false } });

  assert.deepEqual((await send('wecom')).body, { msgtype: 'text', text: { content: whole } });
  assert.deepEqual((await send('slack', '/plain')).body, { text: whole });
  assert.deepEqual((await send('discord', '/plain')).body, { content: whole, allowed_mentions: { parse: [] } });
  assert.deepEqual((await send('bark', '/bark')).body, { title: notice.title, body: notice.lines[0], group: 'Waymark', url: notice.link, level: 'timeSensitive' });

  const generic = await send('generic', '/plain', 'k');
  assert.deepEqual(generic.body, { source: 'waymark', title: notice.title, text: whole, events: notice.facts });
  assert.equal(generic.headers['x-waymark-signature'], `sha256=${createHmac('sha256', 'k').update(`${generic.headers['x-waymark-timestamp']}.${generic.raw}`).digest('hex')}`);
  assert.equal((await send('generic', '/plain')).headers['x-waymark-signature'], undefined);
});

test('the service follows from the address, and an address of none is a plain webhook', () => {
  const of = (url: string) => formatOf({ url }).id;
  assert.deepEqual(['https://open.feishu.cn/open-apis/bot/v2/hook/x', 'https://open.larksuite.com/x', 'https://oapi.dingtalk.com/robot/send?access_token=x', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x', 'https://hooks.slack.com/services/a/b/c', 'https://discord.com/api/webhooks/1/x', 'https://api.day.app/KEY/', 'https://example.com/slack', 'https://hooks.slack.com.evil.example/x'].map(of),
    ['feishu', 'feishu', 'dingtalk', 'wecom', 'slack', 'discord', 'bark', 'generic', 'generic']);
  assert.equal(formatOf({ url: 'https://example.com/', type: 'slack' }).id, 'slack');
  const bark = WEBHOOK_FORMATS.find(({ id }) => id === 'bark')!.request(notice, { url: new URL('https://api.day.app/KEY/推送标题/这里改成你自己的推送内容'), now: NOW });
  assert.equal(bark.url.href, 'https://api.day.app/KEY', 'the sample text of the app is not sent along');
});

test('a refusal in a body with HTTP 200 is a failure, with the words of the service', async t => {
  const { url } = await service(t, ({ path }) => path === '/ding' ? { body: '{"errcode":310000,"errmsg":"sign not match"}' } : path === '/feishu' ? { body: '{"code":19021,"msg":"sign match fail"}' } : path === '/html' ? { body: '<html>Sign in to this Wi-Fi' } : { status: 503 });
  assert.deepEqual(await notifier.notify(notice, local(`${url}/ding`, { type: 'dingtalk' })), { ok: false, status: 200, code: '310000', error: 'DingTalk refused the message (errcode 310000: sign not match)' });
  assert.equal((await notifier.notify(notice, local(`${url}/ding`))).ok, false, 'also where the service was not named');
  assert.match((await notifier.notify(notice, local(`${url}/feishu`, { type: 'feishu' }))).error!, /19021.*sign match fail/);
  assert.match((await notifier.notify(notice, local(`${url}/html`, { type: 'wecom' }))).error!, /did not say that it took the message/);
  assert.deepEqual(await notifier.notify(notice, local(`${url}/down`)), { ok: false, status: 503, error: 'Webhook (JSON) answered HTTP 503', again: true });
});

test('addresses of this computer and its network are refused, after the name is resolved and also behind a redirect', async t => {
  const { seen, url } = await service(t, () => ({ body: 'ok' }));
  const secure = url.replace('http:', 'https:');
  for (const address of [secure, 'https://169.254.169.254/latest/meta-data', 'https://10.1.2.3/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://0x7f000001/', 'https://localhost/', 'https://192.168.1.1/']) {
    const result = await notifier.notify(notice, channel({ url: address }));
    assert.deepEqual([result.ok, result.code], [false, 'PRIVATE_ADDRESS'], address);
  }
  // The name is asked once: an answer that changes between the check and the connection has nothing to change.
  let asked = 0;
  const rebinding = new WebhookNotifier(async () => { asked++; return asked === 1 ? [{ address: '203.0.113.9', family: 4 }, { address: '10.0.0.1', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]; });
  assert.equal((await rebinding.notify(notice, channel({ url: 'https://hook.example/' }))).code, 'PRIVATE_ADDRESS', 'one private address among several is enough');
  assert.equal(asked, 1);
  const elsewhere = await service(t, () => ({ status: 302, headers: { location: `${url}/inner` } }));
  const pinned = new WebhookNotifier(async () => [{ address: '127.0.0.1', family: 4 }]);
  const result = await pinned.notify(notice, local(`http://hook.example:${new URL(elsewhere.url).port}/x`));
  assert.deepEqual([result.ok, result.status, elsewhere.seen.length], [false, 302, 1]);
  assert.match(result.error!, /redirect, which is not followed/);
  assert.equal(seen.length, 0, 'nothing reached this computer');
  assert.equal((await notifier.notify(notice, channel({ url }))).ok, false, 'http only for a server of the own network');
});

test('what counts as private', () => {
  for (const address of ['127.0.0.1', '0.0.0.0', '10.0.0.1', '172.31.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fd00:ec2::254', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', 'not an address', '']) assert.equal(isPrivateAddress(address), true, address);
  for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '198.18.0.7', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::']) assert.equal(isPrivateAddress(address), false, address);
});

test('channels: a mistake costs that channel, says why, and never repeats the address', () => {
  const said: string[] = [];
  const settings = notificationSettings({ channels: [{ url: 'http://hook.example/SECRET' }, { url: 'https://hook.example/SECRET', secret: 'x' }, { name: 'a', url: 'https://u:p@hook.example/' }, { url: 'https://hook.example/2' }, 'x'], events: ['schedule_done', 'nonsense'] }, message => said.push(message));
  assert.deepEqual(settings, { channels: [{ name: 'hook.example', url: 'https://hook.example/SECRET', secret: 'x' }, { name: 'hook.example 2', url: 'https://hook.example/2' }], events: ['schedule_done'] });
  assert.equal(said.length, 3);
  assert.doesNotMatch(said.join(), /SECRET|u:p/);
  assert.match(channelProblem({ url: 'http://x.example/' })!, /https.*allowPrivateHosts/);
  assert.deepEqual(plaintextSecrets({ notifications: settings }).sort(), ['https://hook.example/2', 'https://hook.example/SECRET', 'x'], 'sealed with the other secrets of the settings');
  assert.ok(fitsSlot('notifier', new WebhookNotifier()) && !fitsSlot('ocr', new WebhookNotifier()));
});

function desk(more: Partial<NotificationServices> = {}) {
  let now = Date.parse('2026-12-24T01:00:00Z');
  const sent: Notice[] = [], ledger: any[] = [];
  let reply = { ok: true } as Awaited<ReturnType<Notifier['notify']>>;
  const services: NotificationServices = {
    options: () => ({ channels: [channel({ url: 'https://hook.example/SECRET' })] }), base: 'http://127.0.0.1:9510', t: () => createTranslator('en').t, now: () => now,
    notifier: () => ({ notify: async (given: Notice) => { sent.push(given); return reply; } }) as unknown as Notifier,
    audit: { record: (event: never) => { ledger.push(event); return event; } }, taskOf: () => ({ name: 'Buy tea', profile: 'shop' }), siteOf: page => page === 3 ? 'https://shop.example' : undefined, sleep: async () => undefined, ...more
  };
  const it = new Notifications(services);
  return { it, sent, ledger, later: (ms: number) => { now += ms; }, answer: (next: typeof reply) => { reply = next; } };
}
const help = (id: string, more: object = {}) => ({ id, taskId: 't', kind: 'login', reason: 'The page says: your code is 482913, balance 1,204 EUR', page: 3, status: 'pending', createdAt: '', ...more }) as never;
const plan = { id: 'p1', name: 'Prices <@everyone>', url: 'https://shop.example/a?token=abc', enabled: true, time: '09:00', timezone: 'UTC', days: [1] } as never;
const run = (status: string, more: object = {}) => ({ run: 'r', at: '', status, trigger: 'scheduled', message: 'Schedule stopped: HTTP 429.', ...more }) as never;

for (const stop of ['remove', 'close']) test(`a channel that is waiting to retry gets no more messages after ${stop}`, async () => {
  const channels = [channel({ url: 'https://hook.example/local' })];
  const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const { it, sent, answer } = desk({ options: () => ({ channels }), sleep: async () => { waiting.resolve(); await resume.promise; } });
  answer({ ok: false, again: true });
  it.onHelp(help('h'));
  await waiting.promise;
  it.onRun(plan, run('failed'));
  it.flush();
  if (stop === 'remove') channels.splice(0, 1, channel({ url: 'https://replacement.example/local' }));
  else it.close();
  answer({ ok: true });
  resume.resolve();
  await it.settled();
  assert.equal(sent.length, 1);
  it.close();
});

test('a request for help goes out once, says what kind and where, and none of the words an agent wrote', async () => {
  const { it, sent, later } = desk();
  it.onHelp(help('h1'));
  it.onHelp(help('h1', { reason: 'edited' }));
  await it.settled();
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].title, sent[0].lines, sent[0].link], ['Waymark: An AI is waiting for you', ['Buy tea · shop.example · account shop: Sign-in needed'], 'http://127.0.0.1:9510/copilot/3']);
  assert.doesNotMatch(JSON.stringify(sent), /482913|1,204|page says/);
  // The agent gave up and asks again: the person knows. After an hour they are reminded, with a count.
  for (const id of ['h2', 'h3']) { it.onHelp(help(id)); it.onHelp(help(id, { status: 'cancelled' })); later(60_000); it.flush(); }
  await it.settled();
  assert.equal(sent.length, 1);
  later(3600_000); it.onHelp(help('h4')); it.flush(); await it.settled();
  assert.match(sent[1].lines[0], /2 more times/);
  // Dealt with: the next request is a new one.
  it.onHelp(help('h4', { status: 'resolved' })); later(60_000); it.onHelp(help('h5')); it.flush(); await it.settled();
  assert.equal(sent.length, 3);
});

test('a schedule that keeps failing is told once, and again after it had worked in between', async () => {
  const { it, sent, later, ledger } = desk();
  const step = async (status: string, more?: object) => { it.onRun(plan, run(status, more)); later(3600_000); it.flush(); await it.settled(); };
  for (let n = 0; n < 5; n++) await step('failed');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].lines, ['Prices ‹＠everyone› · shop.example: The site answered 429: too many visits for its liking.']);
  assert.doesNotMatch(JSON.stringify(sent), /token|abc/);
  await step('succeeded');
  assert.equal(sent.length, 1, 'a run that went well is only for who asks');
  await step('failed');
  assert.equal(sent.length, 2);
  await step('failed', { trigger: 'manual' });
  assert.equal(sent.length, 2);
  assert.deepEqual(ledger.map(({ action }) => action), ['notification.sent', 'notification.sent']);
  assert.doesNotMatch(JSON.stringify(ledger), /SECRET|hook\.example/, 'the ledger does not have the address');
  // Text a module threw may come from a page; a code may not.
  it.onRun({ ...(plan as object), id: 'm1', url: undefined, module: 'prices' } as never, run('failed', { message: 'Order 991 of Ms Li', code: undefined }));
  it.onRun({ ...(plan as object), id: 'm2', url: undefined, module: 'prices' } as never, run('failed', { message: 'Order 991 of Ms Li', code: 'SITE_PUSHBACK' }));
  it.flush(); await it.settled();
  assert.doesNotMatch(JSON.stringify(sent), /991|Ms Li/);
  assert.match(sent.at(-1)!.lines.join(), /The module reported an error.*SITE_PUSHBACK/);
  // Its code says it in the language and on the clock of whoever is told, and what a script or a path says stays here.
  const zh = createTranslator('zh-CN'), told = desk({ options: () => ({ channels: [channel({})], events: ['schedule_failed'] }), t: () => zh.t, reader: () => ({ t: zh.t, locale: 'zh-CN', zone: 'Asia/Shanghai' }) });
  const tell = async (id: string, more: object) => { told.it.onRun({ ...(plan as object), id } as never, run('failed', more)); told.it.flush(); await told.it.settled(); return JSON.stringify(told.sent.at(-1)); };
  assert.match(await tell('w1', { message: 'Schedule stopped: login_wall.', why: { code: 'SITE_REFUSED', values: { reason: 'login_wall', pages: 'https://shop.example', until: '2026-12-29T04:31:45.811Z' } } }), /网站要求先登录，所以没有读到。去 shop\.example 的其他任务也等到 12月29日 12:31 以后。/);
  const failed = await tell('w2', { message: '', why: { code: 'PROGRAM_FAILED', values: { exit: 3, words: 'Order 991' } } });
  assert.ok(failed.includes('退出码 3') && !failed.includes('991'), failed);
  const gone = await tell('w3', { message: '', code: 'PROGRAM_GONE', why: { code: 'PROGRAM_GONE', values: { path: 'C:\\Users\\li\\x.py' } } });
  assert.ok(gone.includes('PROGRAM_GONE') && !gone.includes('Users'), gone);
});

test('#330 what a strategy found goes out with its links where that strategy was asked to tell, and only then', async () => {
  const { it, sent } = desk({ options: () => ({ channels: [channel({})], events: ['schedule_failed'] }) });
  const watch = { id: 's1', name: 'Hot lists: Weibo', enabled: true, time: '09:00', timezone: 'UTC', days: [1], recipe: { id: 'watch.hot-lists', version: '1.0.0', inputs: {}, effects: 'read' } } as never;
  const found = [{ text: 'Photo <b>printers</b> @all', value: 'Weibo #2', url: 'https://s.weibo.com/weibo?q=1' }, { text: 'Two', url: 'javascript:alert(1)' }, { value: 'without a title' }];
  it.onRun(watch, run('succeeded', { summary: '5 new entries, 2 of them about “print”.', result: { summary: 'x', blocks: [], found } }));
  await it.settled();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Waymark: Something new');
  assert.deepEqual(sent[0].lines, ['Hot lists: Weibo: 5 new entries, 2 of them about “print”.\n· Photo ‹b›printers‹/b› ＠all — Weibo #2\nhttps://s.weibo.com/weibo?q=1\n· Two']);
  assert.deepEqual(sent[0].facts[0].found?.map(({ url }) => url), ['https://s.weibo.com/weibo?q=1', undefined], 'a link leads somewhere or is none');
  it.onRun(watch, run('succeeded', { summary: 'nothing new', result: { summary: 'x', blocks: [] } }));
  it.onRun(watch, run('succeeded', { trigger: 'manual', result: { found } }));
  // What a module calls `found` is its own.
  it.onRun({ ...(plan as object), id: 'm3', url: undefined, module: 'prices' } as never, run('succeeded', { result: { found } }));
  it.flush(); await it.settled();
  assert.equal(sent.length, 1);
  it.onRun(watch, run('failed', { message: 'title is "Order 991"', code: 'NOTHING_READ' })); it.flush(); await it.settled();
  assert.match(sent[1].lines[0], /^Hot lists: Weibo: Nothing could be read this time/);
  assert.doesNotMatch(JSON.stringify(sent), /991/);
});

test('troubles that come together go out together; done runs and other events only where asked for', async () => {
  const { it, sent } = desk();
  for (let n = 0; n < 12; n++) it.onRun({ ...(plan as object), id: `p${n}`, name: `Plan ${n}` } as never, run('failed'));
  it.onLedger({ action: 'egress.circuit_open', detail: { egress: 'socks5://user:pw@10.0.0.1:1080', profile: 'shop', netError: 'ERR_PROXY_CONNECTION_FAILED' } });
  await it.settled();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Waymark: 13 things need a look');
  assert.deepEqual([sent[0].lines.length, sent[0].lines.at(-1), sent[0].facts.length], [9, 'and 5 more', 13]);
  assert.doesNotMatch(JSON.stringify(sent), /socks5|10\.0\.0\.1/);

  const quiet = desk({ options: () => ({ channels: [channel({})], events: ['schedule_done'] }) });
  quiet.it.onHelp(help('h1')); quiet.it.onRun(plan, run('failed')); quiet.it.onRun(plan, run('succeeded', { rows: 25 }));
  await quiet.it.settled();
  assert.deepEqual(quiet.sent.map(({ lines }) => lines), [['Prices ‹＠everyone›: 25 rows returned']]);
  const off = desk({ options: () => undefined });
  off.it.onHelp(help('h1')); await off.it.settled();
  assert.equal(off.sent.length, 0, 'off until there is a channel');
});

test('what was dealt with before it went out is not sent; sending is tried again only when nothing arrived', async () => {
  const { it, sent, answer, ledger } = desk();
  it.onHelp(help('h0', { page: undefined, taskId: 'x' })); await it.settled();
  it.onHelp(help('h1')); it.onHelp(help('h1', { status: 'claimed' }));
  it.flush(); await it.settled();
  assert.equal(sent.length, 1);
  answer({ ok: false, status: 503, again: true });
  it.onRun(plan, run('failed')); it.flush(); await it.settled();
  assert.equal(sent.length, 4, 'three attempts');
  answer({ ok: false, code: '310000', error: 'refused at https://hook.example/SECRET' });
  assert.deepEqual((await it.test()).map(({ ok, attempts, error }) => ({ ok, attempts, error })), [{ ok: false, attempts: 1, error: 'refused at [webhook]' }]);
  assert.deepEqual(ledger.map(({ action }) => action), ['notification.sent', 'notification.failed', 'notification.failed']);
});

test('a channel that does not answer holds up no other, and its own messages stay in order', async () => {
  const got: string[] = [];
  let release!: () => void;
  const stuck = new Promise<void>(done => { release = done; });
  const { it } = desk({ options: () => ({ channels: [channel({ name: 'slow' }), channel({ name: 'quick', url: 'https://other.example/' })] }), notifier: () => ({ notify: async (given: Notice, to: NotificationChannel) => { if (to.name === 'slow' && !got.includes('slow 1')) await stuck; got.push(`${to.name} ${given.lines.length}`); return { ok: true }; } }) as unknown as Notifier });
  it.onRun(plan, run('failed')); it.flush();
  for (const id of ['x', 'y']) it.onRun({ ...(plan as object), id } as never, run('failed'));
  it.flush();
  await new Promise(done => setTimeout(done, 20));
  assert.deepEqual(got, ['quick 1', 'quick 2']);
  release(); await it.settled();
  assert.deepEqual(got.slice(2), ['slow 1', 'slow 2']);
});

test('over HTTP: a channel is added sealed and without a restart, tested, used for real events, and removed', async t => {
  const { seen, url } = await service(t);
  const s = await accessServer({ hooks: { humanHelp: () => undefined } });
  t.after(() => s.close());
  useSecretStore(fakeSecretStore(dirname(s.config.settingsFile), join(dirname(s.config.settingsFile), 'keys')).store);
  assert.deepEqual((await s.send('/api/notifications')).body.channels, []);
  assert.deepEqual((await s.send('/api/notifications/test', { method: 'POST', body: {} })).body, { ok: false, desktop: false, channels: [] });
  const refused = await s.send('/api/notifications', { body: { action: 'add', url: `${url}/hook/T0KEN` } });
  assert.deepEqual([refused.status, refused.body.code], [400, 'USAGE']);
  assert.match(refused.body.error, /https.*allowPrivateHosts.*Nothing was saved/);
  const added = await s.send('/api/notifications', { body: { action: 'add', name: '我的群', url: `${url}/hook/T0KEN`, secret: 'k', allowPrivateHosts: true } });
  assert.equal(added.status, 200, added.text);
  assert.deepEqual([added.body.channels.length, added.body.channels[0].name, added.body.channels[0].type, added.body.channels[0].signed], [1, '我的群', 'generic', true]);
  assert.doesNotMatch(added.text, /T0KEN/);
  const kept = readFileSync(s.config.settingsFile, 'utf8');
  assert.doesNotMatch(kept, /T0KEN|"k"/);
  assert.match(kept, /\{secret:webhook-[0-9a-f]{16}\}/);
  const tested = await s.send('/api/notifications/test', { method: 'POST', body: { channel: '我的群' } });
  assert.deepEqual([tested.body.ok, tested.body.channels[0].ok, seen.length], [true, true, 1]);

  // A real request for help, made over MCP, whose reason quotes a page.
  const asked = await s.call(undefined, 'request_human_help', { kind: 'login', reason: 'Page shows IBAN DE00 1234' });
  assert.equal(asked.error, false, JSON.stringify(asked.value));
  for (const end = Date.now() + 5000; seen.length < 2 && Date.now() < end;) await new Promise(done => setTimeout(done, 20));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].body.events[0].event, 'human_help');
  assert.doesNotMatch(seen[1].raw, /IBAN|DE00/);
  assert.equal((await s.send('/api/notifications', { body: { action: 'events', events: ['circuit_open'] } })).body.events.length, 1);
  assert.deepEqual((await s.send('/api/notifications', { body: { action: 'remove', name: '我的群' } })).body.channels, []);
  assert.equal((await s.send('/api/notifications', { body: { action: 'remove', name: '我的群' } })).status, 400);
  assert.equal(JSON.parse(readFileSync(s.config.settingsFile, 'utf8')).notifications.channels?.length ?? 0, 0);
  // An AI does not choose where Waymark sends to.
  assert.equal((await s.call(undefined, 'plugins', { action: 'set_slot', slot: 'notifier', provider: 'notifier.webhook' })).value.code, 'ACTION_DENIED');
});

test('the scheduler tells who listens after a run is kept, never waits for them, and is silent while Waymark stops', async () => {
  const store = new ScheduleStore(join(mkdtempSync(join(tmpdir(), 'wm-notify-')), 'test.sqlite'));
  let now = Date.parse('2026-12-16T23:40Z');
  const { it, sent } = desk({ now: () => now, notifier: () => ({ notify: () => new Promise(() => undefined) }) as unknown as Notifier });
  const heard: string[] = [];
  const scheduler = new Scheduler(store, async () => { throw new Error('Page is gone'); }, undefined, () => true, () => now);
  store.onComplete = (job, report) => { heard.push(`${report.trigger} ${store.history(job.id)[0].status}`); it.onRun(job, report); throw new Error('a listener that fails'); };
  const id = store.save({ enabled: true, name: 'Daily', time: '07:40', days: [1, 2, 3, 4, 5, 6, 7], timezone: 'Asia/Shanghai', url: 'https://example.org/a' }, now - 1);
  scheduler.tick();
  for (const end = Date.now() + 5000; !heard.length && Date.now() < end;) await new Promise(done => setTimeout(done, 10));
  assert.deepEqual([heard, store.history(id)[0].status], [['scheduled failed'], 'failed'], 'kept before anybody hears of it, and although the message never ends');
  assert.equal(sent.length, 0);
  now += 86_400_000;
  await scheduler.stop();
  assert.equal(store.onComplete, undefined);
  it.close();
});

test('another program or module can fill the slot', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'wm-notifier-')), script = join(folder, 'mail.mjs'), module = join(folder, 'pager.mjs');
  writeFileSync(script, `import { createInterface } from 'node:readline';\ncreateInterface({ input: process.stdin }).on('line', line => { const { id, notice, channel } = JSON.parse(line); console.log(JSON.stringify({ id, ok: notice.title.startsWith('Waymark') && channel.name === 'c', code: 'mail' })); });`);
  writeFileSync(module, `export default { manifest: { id: 'notifier.pager', version: '1', kind: 'notification', runtime: 'local-js', dataEgress: 'remote', description: 'x' }, notify: async () => ({ ok: true, code: 'pager' }) };`);
  const config = loadConfig('desktop', { quiet: true });
  config.capabilities.plugins = [{ id: 'notifier.mail', kind: 'notifier', command: [process.execPath, script] }, { module }] as never;
  const registry = createLocalCapabilities(config);
  await loadPlugins(config, registry, registry.get('action.pointer.bezier') as never);
  for (const [id, code] of [['notifier.mail', 'mail'], ['notifier.pager', 'pager']]) {
    const found = registry.get(id) as Notifier & { close?: () => Promise<void> };
    t.after(() => found.close?.());
    assert.ok(fitsSlot('notifier', found), id);
    const { ok, code: said } = await found.notify(notice, channel({}));
    assert.deepEqual({ ok, said }, { ok: true, said: code });
  }
});
