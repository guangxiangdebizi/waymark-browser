import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import { test, type TestContext } from 'node:test';
import { chromeLaunchOptions, localLookupRules, oneBypassList } from '../src/browser/network/ProfileTransport.js';
import { ProxyBridgePool } from '../src/browser/network/ProxyBridge.js';
import { proxyReason, type Checks } from '../src/browser/network/proxyReason.js';
import { answerOf, environmentSettings, macSettings, useSystemProxy, windowsSettings } from '../src/browser/network/systemProxy.js';
import { bypassList, directHostProblem, goesDirect, hostMatches, resolverGlobs } from '../src/core/hostPatterns.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { pacScript, profileSettings, proxyPlan, requiresLocalBridge, routeFor } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';

const config = (profiles: Record<string, unknown>, proxy: Record<string, unknown> = {}, network: Record<string, unknown> = {}) =>
  ({ browser: { headless: true }, profiles, proxy, network: networkSettings(network) }) as unknown as AppConfig;

// ---------------------------------------------------------------------------------------------- one list, four languages
/** Chromium's MatchPattern: * is any run of characters, ? at most one. */
const chromiumMatch = (glob: string, host: string) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.?')}$`).test(host);

test('a list of direct hosts means the same to the route, the PAC script, the resolver rules and the bypass list', () => {
  const list = ['intranet.example', '*.corp.example', '10.0.0.0/8', '172.16.0.0/12', '192.168.7.0/26', '203.0.113.9'];
  const direct = ['intranet.example', 'corp.example', 'a.corp.example', 'a.b.corp.example', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.7.63', '203.0.113.9'];
  const proxied = ['www.intranet.example', 'notcorp.example', 'corp.example.com', '11.0.0.1', '172.32.0.1', '172.15.0.1', '203.0.113.90', 'example.com', '10.example.com'];
  const script = pacScript([], 'PROXY p.example:1', list);
  const pac = (host: string) => runInNewContext(`${script}; FindProxyForURL("http://${host}/", ${JSON.stringify(host)})`) as string;
  const globs = resolverGlobs(list);
  for (const host of [...direct, ...proxied]) {
    const expected = direct.includes(host);
    assert.equal(goesDirect(list, host), expected, host);
    assert.equal(pac(host) === 'DIRECT', expected, `PAC: ${host}`);
    assert.equal(routeFor(config({ p: { proxy: 'http://p.example:1', directHosts: list } }), 'p', `http://${host}/`).via === 'directHosts', expected, `route: ${host}`);
    // The rules only decide what may be looked up, and one range of 2 bits more than a byte is as wide as its byte there.
    if (expected) assert.ok(globs.some(glob => chromiumMatch(glob, host)), `resolver: ${host}`);
    else if (!host.startsWith('10.')) assert.ok(!globs.some(glob => chromiumMatch(glob, host)), `resolver: ${host}`);
  }
  assert.equal(bypassList(list), 'intranet.example;corp.example;*.corp.example;10.0.0.0/8;172.16.0.0/12;192.168.7.0/26;203.0.113.9');
  assert.equal(goesDirect(['10.0.0.0/8'], 'build.corp.example'), false, 'a name is not looked up to decide');
  assert.equal(hostMatches('*.corp.example', 'corp.example'), true);
});

test('an entry has to name a host: everything, an address with scheme or port, and half of the internet are refused', () => {
  for (const good of ['intranet', 'a.example', '*.a.example', '10.0.0.0/8', '192.168.1.5', 'under_score.example', 'BIG.example']) assert.equal(directHostProblem(good), undefined, good);
  for (const bad of ['', '*', '*.', '*.*', 'a*.example', 'https://a.example', 'a.example:80', 'a.example/x', '0.0.0.0/0', '10.0.0.0/7', '10.0.0.0/33', '10.0.0/8', '*.10.0.0.1', '<local>', '<-loopback>', 'a;b', 'a.example ~NOTFOUND , MAP * x', 7]) assert.ok(directHostProblem(bad), String(bad));
  assert.throws(() => profileSettings(config({ p: { directHosts: ['https://a.example'] } })), /profiles\.p\.directHosts\[0\].*no scheme, port or path/);
  assert.throws(() => profileSettings(config({}, { directHosts: ['*'] })), /proxy\.directHosts\[0\]/);
});

test('the list of a profile and that of every profile both count, whatever the proxy is', () => {
  const at = (proxy: Record<string, unknown>, own?: string) => config({ p: { ...(own ? { proxy: own } : {}), directHosts: ['Own.example'] } }, { ...proxy, directHosts: ['shared.example'] });
  for (const settings of [at({}, 'http://u.example:1'), at({}, 'system'), at({}, 'pool:auto'), at({ default: 'http://u.example:1' }), at({ default: 'http://u.example:1', rules: [{ match: ['shared.example', 'own.example'], server: 'http://other.example:1' }] })]) {
    for (const host of ['own.example', 'shared.example']) assert.deepEqual(routeFor(settings, 'p', `https://${host}/`), { server: { kind: 'direct' }, via: 'directHosts' });
    assert.equal(routeFor(settings, 'default', 'https://own.example/').via === 'directHosts', false, 'not in other profiles');
    assert.notEqual(routeFor(settings, 'p', 'https://else.example/').via, 'directHosts');
    assert.deepEqual(proxyPlan(settings, 'p').direct, ['shared.example', 'own.example']);
  }
  assert.equal('direct' in proxyPlan(at({}, 'direct'), 'p'), false, 'nothing to go around');
});

test('what Chrome is started with: one bypass list, the hosts still looked up here, and the bridge for the system proxy', async () => {
  const launch = async (proxy: string, more: Record<string, unknown> = {}) => (await chromeLaunchOptions(config({ p: { proxy, directHosts: ['*.corp.example', '10.0.0.0/8'], ...more } }), 'p', undefined, async () => 4000, async () => 4001)).args;
  const fixed = await launch('http://u.example:1');
  assert.ok(fixed.includes('--proxy-server=http://u.example:1') && fixed.includes('--proxy-bypass-list=corp.example;*.corp.example;10.0.0.0/8'));
  const rules = fixed.find(arg => arg.startsWith('--host-resolver-rules='))!;
  for (const glob of ['corp.example', '*.corp.example', '10.*', 'u.example']) assert.ok(rules.split(' , ').includes(`EXCLUDE ${glob}`), glob);
  assert.ok((await launch('pool:auto')).includes('--proxy-server=http://127.0.0.1:4000'));
  const system = await launch('system');
  assert.ok(system.includes('--proxy-server=http://127.0.0.1:4001'), 'no browser takes the system proxy together with a list, so the bridge stands in between');
  assert.equal(system.some(arg => arg.startsWith('--host-resolver-rules=')), false, 'as with the system proxy alone');
  assert.equal((await launch('system', { directHosts: [] })).some(arg => arg.startsWith('--proxy')), false, 'without a list nothing changes');
  assert.equal(requiresLocalBridge(proxyPlan(config({ p: { proxy: 'http://u.example:1', directHosts: ['a.example'] } }), 'p'), { nonChromium: true }), true);
  assert.deepEqual(oneBypassList(['--a', '--proxy-bypass-list=x', '--proxy-bypass-list=y;z']), ['--a', '--proxy-bypass-list=x;y;z'], 'Chromium reads the last one only');
});

test('a rule for "*.example" covers example itself in the lookups too, on either side of the proxy', () => {
  const upstream = 'http://u.example:1', rules = [{ match: ['*.shop.example'], server: 'direct' }];
  const direct = localLookupRules(proxyPlan(config({}, { default: upstream, rules }), 'default'))!.split(' , ');
  assert.ok(direct.includes('EXCLUDE shop.example') && direct.includes('EXCLUDE *.shop.example'), 'shop.example goes direct, so it has to be found');
  const proxied = localLookupRules(proxyPlan(config({}, { default: 'direct', rules: [{ ...rules[0], server: upstream }] }), 'default'))!.split(' , ');
  assert.ok(proxied.includes('MAP shop.example ~NOTFOUND'), 'shop.example goes to the proxy, so this resolver does not hear of it');
});

// ----------------------------------------------------------------------------------------------------- the system proxy
test('the system proxy is read as Windows, macOS and the environment say it', () => {
  const registry = (more: string) => `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    User Agent    REG_SZ    Mozilla/4.0\r\n${more}\r\n`;
  const on = '    ProxyEnable    REG_DWORD    0x1\r\n';
  const windows = windowsSettings(registry(`${on}    ProxyServer    REG_SZ    127.0.0.1:7890\r\n    ProxyOverride    REG_SZ    localhost;10.*;*.corp.example;<local>`));
  assert.equal(answerOf(windows, 'https://example.com/x'), 'PROXY 127.0.0.1:7890');
  for (const straight of ['http://10.1.2.3/', 'http://a.corp.example/', 'http://intranet/', 'http://localhost:3000/']) assert.equal(answerOf(windows, straight), 'DIRECT', straight);
  const each = windowsSettings(registry(`${on}    ProxyServer    REG_SZ    http=a.example:1;https=b.example:2;socks=c.example:3`));
  assert.deepEqual([answerOf(each, 'http://x.example/'), answerOf(each, 'wss://x.example/')], ['PROXY a.example:1', 'PROXY b.example:2']);
  assert.equal(answerOf(windowsSettings(registry(`${on}    ProxyServer    REG_SZ    socks=c.example:3`)), 'https://x.example/'), 'SOCKS5 c.example:3');
  assert.equal(answerOf(windowsSettings(registry('    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7890')), 'https://x.example/'), 'DIRECT');
  assert.equal(answerOf(windowsSettings(registry('    AutoConfigURL    REG_SZ    http://wpad.example/p.pac')), 'https://x.example/'), undefined, 'a script has to be run to know');

  const mac = macSettings(`<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n    2 : intranet.example\n  }\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : p.example\n  HTTPSEnable : 0\n  ProxyAutoConfigEnable : 0\n  SOCKSEnable : 0\n}`);
  assert.deepEqual([answerOf(mac, 'http://x.example/'), answerOf(mac, 'https://x.example/'), answerOf(mac, 'http://intranet.example/')], ['PROXY p.example:8080', 'DIRECT', 'DIRECT']);

  const env = environmentSettings({ https_proxy: 'http://user:word@p.example:3128', ALL_PROXY: 'socks5://s.example:1080', NO_PROXY: '.corp.example,10.0.0.1' });
  assert.deepEqual(['https://x.example/', 'http://x.example/', 'https://corp.example/', 'https://a.corp.example/', 'http://10.0.0.1/'].map(url => answerOf(env, url)), ['PROXY p.example:3128', 'SOCKS5 s.example:1080', 'DIRECT', 'DIRECT', 'DIRECT']);
});

const serve = async (t: TestContext, listener: RequestListener): Promise<{ server: Server; port: number }> => {
  const server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, port: (server.address() as AddressInfo).port };
};
/** One request for an absolute address, as a browser sends it to a proxy. */
const through = (port: number, address: string) => new Promise<string>((resolve, reject) => {
  const socket = connect(port, '127.0.0.1', () => socket.write(`GET ${address} HTTP/1.1\r\nHost: ${new URL(address).host}\r\nConnection: close\r\n\r\n`));
  let text = '';
  socket.on('data', part => { text += part; }).on('end', () => resolve(text)).on('error', reject);
});

test('behind the bridge the system proxy is asked for every connection, the list goes around it, and no answer means nothing is sent', async t => {
  const seen: string[] = [];
  const site = await serve(t, (_request, response) => response.end('site'));
  const proxy = await serve(t, (request, response) => { seen.push(request.url!); response.end('proxy'); });
  const pool = new ProxyBridgePool();
  t.after(() => pool.closeAll());
  t.after(() => useSystemProxy(undefined));
  const port = await pool.ensurePort('p', proxyPlan(config({ p: { proxy: 'system', directHosts: ['127.0.0.0/8'] } }), 'p'));
  let answer: string | undefined = `PROXY 127.0.0.1:${proxy.port}`;
  useSystemProxy(async () => answer);
  assert.match(await through(port, `http://127.0.0.1:${site.port}/a`), /\r\n\r\n.*site/s, 'on the list');
  assert.deepEqual(seen, []);
  assert.match(await through(port, 'http://shop.example/b'), /proxy/);
  assert.deepEqual(seen, ['http://shop.example/b']);
  answer = undefined;
  assert.match(await through(port, 'http://shop.example/c'), /^HTTP\/1\.1 502/, 'unknown is not direct');
  assert.equal(seen.length, 1);
});

// ------------------------------------------------------------------------------------------------ the likely reason
const reset = new Error('page.goto: net::ERR_CONNECTION_RESET at http://build.corp.example/');
function checks(answers: Record<string, string[]>, more: Partial<Checks> = {}): { asked: string[]; tried: string[]; checks: Partial<Checks> } {
  const asked: string[] = [], tried: string[] = [];
  return { asked, tried, checks: { lookup: async host => { asked.push(host); return answers[host] ?? []; }, answers: async (address, port) => { tried.push(`${address}:${port}`); return true; }, systemProxy: async () => 'PROXY 127.0.0.1:7890', ...more } };
}
const reason = (settings: AppConfig, address: string, use: Partial<Checks>, failure: Parameters<typeof proxyReason>[3] = { error: reset }, profile = 'work') => proxyReason(settings, async () => profile, address, failure, use);

test('Z9: a host of the own network that failed behind the system proxy is named, with the call that helps', async () => {
  const look = checks({ 'build.corp.example': ['10.20.0.7'] }), settings = config({ work: { proxy: 'system', directHosts: ['git.corp.example'] } });
  const found = await reason(settings, 'http://build.corp.example:8080/x?token=secret', look.checks);
  assert.equal(found?.directAddress, '10.20.0.7:8080');
  assert.equal(found?.proxy, 'system (PROXY 127.0.0.1:7890)');
  assert.match(String(found?.hint), /The proxy is the likely reason: build\.corp\.example is 10\.20\.0\.7.*Nothing was sent there.*this computer's own address.*directHosts/s);
  assert.doesNotMatch(JSON.stringify(found), /secret/);
  assert.deepEqual(found?.example, { tool: 'profiles', action: 'configure', profile: 'work', directHosts: ['git.corp.example', 'build.corp.example'] }, 'the list is set as a whole, so what is on it comes along');
  assert.deepEqual([look.asked, look.tried], [['build.corp.example'], ['10.20.0.7:8080']]);
  assert.deepEqual((await reason(config({}, { directHosts: ['a.example'] }), 'https://build.corp.example/', look.checks, { status: 502 }, 'default'))?.example, { tool: 'network', action: 'settings', directHosts: ['a.example', 'build.corp.example'] }, 'a proxy that answers 502, and the profile that has no settings of its own');
});

test('Z9: the proxy is not blamed where it is not the reason', async () => {
  const settings = config({ work: { proxy: 'system' }, straight: { proxy: 'direct' } }), inside = { 'build.corp.example': ['10.20.0.7'] }, at = 'http://build.corp.example/';
  assert.equal(await reason(settings, 'http://shop.example/', checks({ 'shop.example': ['203.0.113.9'] }).checks), undefined, 'a public address');
  const excepted = checks(inside, { systemProxy: async () => 'DIRECT' });
  assert.equal(await reason(settings, at, excepted.checks), undefined, 'the system sends it straight already');
  assert.deepEqual(excepted.asked, []);
  assert.equal(await reason(settings, at, checks(inside, { answers: async () => false }).checks), undefined, 'it does not answer without the proxy either');
  assert.equal(await reason(settings, at, checks(inside).checks, undefined, 'straight'), undefined, 'no proxy');
  assert.equal(await reason(settings, at, checks(inside).checks, { status: 404 }), undefined, 'the site answered');
  assert.equal(await reason(settings, at, checks(inside).checks, { error: new Error('net::ERR_CERT_DATE_INVALID') }), undefined, 'the site was reached');
  const loopback = checks({});
  assert.equal(await reason(settings, 'http://127.0.0.1:1/', loopback.checks), undefined, 'never goes to a proxy');
  assert.deepEqual([loopback.asked, loopback.tried], [[], []]);
});

test('Z9: 198.18.0.0/15 is an own network, unless every name gets an address from it', async () => {
  const settings = config({ work: { proxy: 'system' } }), at = 'http://build.corp.example/';
  assert.equal((await reason(settings, at, checks({ 'build.corp.example': ['198.18.4.4'] }).checks))?.directAddress, '198.18.4.4:80');
  assert.equal(await reason(settings, at, checks({ 'build.corp.example': ['198.18.4.4'], 'waymark.invalid': ['198.18.4.5'] }).checks), undefined, 'placeholders of a proxy program');
});

test('Z9: a name with a private and a public address belongs to the own network, and only the private one is tried', async () => {
  const look = checks({ 'build.corp.example': ['2001:db8:4860::1', '192.168.4.4'] });
  assert.equal((await reason(config({ work: { proxy: 'system' } }), 'http://build.corp.example/', look.checks))?.directAddress, '192.168.4.4:80');
  assert.deepEqual(look.tried, ['192.168.4.4:80']);
});

test('Z9: a profile that keeps its names from the resolver keeps them from it here too', async () => {
  const look = checks({ 'build.corp.example': ['10.20.0.7'], intranet: ['10.20.0.7'] }), settings = config({ work: { proxy: 'http://u.example:1' } });
  assert.equal(await reason(settings, 'http://build.corp.example/', look.checks), undefined, 'nothing is known, so nothing is said');
  const found = await reason(settings, 'http://intranet/', look.checks);
  assert.match(String(found?.hint), /did not look it up/);
  assert.equal(found?.directAddress, undefined);
  assert.deepEqual([look.asked, look.tried], [[], []]);
  assert.equal((await reason(settings, 'http://10.20.0.7/', look.checks))?.directAddress, '10.20.0.7:80', 'an address written as a number needs no lookup');
  assert.equal((await reason(settings, 'http://[fd00::7]/', look.checks))?.example, undefined, 'the list takes none in IPv6 notation, so no call that would be refused');
});

test('Z9: a browser that started before the host was on the list says so', async () => {
  const settings = config({ work: { proxy: 'system', directHosts: ['build.corp.example'] } }), at = 'http://build.corp.example/', look = checks({});
  assert.match(String((await reason(settings, at, look.checks, { error: reset, startedWith: () => [] }))?.hint), /had started/);
  assert.equal(await reason(settings, at, look.checks, { error: reset, startedWith: () => ['build.corp.example'] }), undefined);
  assert.equal(await reason(settings, at, look.checks, { error: reset, startedWith: () => undefined }), undefined);
});

test('a proxy that failed is still named', async () => {
  const found = await reason(config({ work: { proxy: 'http://u.example:1' } }), 'https://shop.example/', checks({}).checks, { error: new Error('net::ERR_PROXY_CONNECTION_FAILED') });
  assert.match(String(found?.hint), /The proxy failed, not necessarily the site: http:\/\/u\.example:1/);
});
