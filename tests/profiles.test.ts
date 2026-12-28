import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { join } from 'node:path';
import {
  DEFAULT_PROFILE, ProfileConfigError, checkProfile, describeProfiles, describeRoute, describeServer, hostMatches, pacAnswer, pacScript,
  parseProxyServer, profileDir, profileNames, profileSettings, proxyCredentials, proxyPlan, redactProxyText, requiresLocalBridge, routeFor, usesProxy
} from '../src/profiles.js';
import { WaymarkError } from '../src/errors.js';

/** The #23 setup: mainland and intranet sites direct, the rest of the listed sites through the local proxy. */
const issue23 = () => ({
  proxy: {
    default: 'direct',
    rules: [
      { match: ['*.t.me', '*.telegram.org', '*.reddit.com', '*.instagram.com', '*.x.com'], server: 'http://127.0.0.1:7890' },
      { match: ['*.corp.example', '*.linux.do'], server: 'direct' }
    ]
  }
});

/** Runs a PAC script the way a browser does (with its shExpMatch). */
function runPac(script: string, url: string): string {
  const shExpMatch = (text: string, pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(text);
  const sandbox: Record<string, unknown> = { shExpMatch };
  vm.runInNewContext(script, sandbox);
  return (sandbox.FindProxyForURL as (url: string, host: string) => string)(url, new URL(url).hostname);
}

test('proxy addresses: direct, system and scheme://host:port, with default ports and credentials', () => {
  assert.deepEqual(parseProxyServer('direct', 'x'), { kind: 'direct' });
  assert.deepEqual(parseProxyServer(' System ', 'x'), { kind: 'system' });
  assert.deepEqual(parseProxyServer('http://127.0.0.1:7890', 'x'), { kind: 'proxy', scheme: 'http', host: '127.0.0.1', port: 7890 });
  assert.deepEqual(parseProxyServer('socks://Proxy.example:1081', 'x'), { kind: 'proxy', scheme: 'socks5', host: 'proxy.example', port: 1081 });
  assert.equal((parseProxyServer('https://p.example', 'x') as { port: number }).port, 443);
  assert.equal((parseProxyServer('socks5://p.example', 'x') as { port: number }).port, 1080);
  assert.deepEqual(parseProxyServer('http://me:p%40ss@p.example:3128', 'x'), { kind: 'proxy', scheme: 'http', host: 'p.example', port: 3128, username: 'me', password: 'p@ss' });
  assert.deepEqual(parseProxyServer('socks5://u:p%40ss@p.example:1080', 'x'), { kind: 'proxy', scheme: 'socks5', host: 'p.example', port: 1080, username: 'u', password: 'p@ss' });
  for (const bad of ['', 'ftp://p:1', '127.0.0.1:7890', 'http://p.example:1/path', 'http://p.example:0', 'socks4://u:p@p.example:1']) {
    assert.throws(() => parseProxyServer(bad, 'proxy.default'), (error: Error) => error instanceof ProfileConfigError && error.message.startsWith('proxy.default'), bad);
  }
  assert.equal(requiresLocalBridge(proxyPlan({ proxy: { default: 'http://p.example:3128' } }, DEFAULT_PROFILE)), false);
  assert.equal(requiresLocalBridge(proxyPlan({ proxy: { default: 'http://u:p@p.example:3128' } }, DEFAULT_PROFILE)), true);
  assert.equal(requiresLocalBridge(proxyPlan({ proxy: { default: 'socks5://u:p@p.example:1080' } }, DEFAULT_PROFILE)), true);
  assert.equal(requiresLocalBridge(proxyPlan({ proxy: { default: 'direct', rules: [{ match: '*.example.com', server: 'socks5://u:p@p.example:1080' }] } }, DEFAULT_PROFILE)), true);
  assert.equal(requiresLocalBridge(proxyPlan(issue23(), DEFAULT_PROFILE)), false);
  assert.equal(requiresLocalBridge(proxyPlan(issue23(), DEFAULT_PROFILE), { nonChromium: true }), true);
  // A password in a setting that does not parse is not repeated in the error.
  assert.throws(() => parseProxyServer('http//me:secret@p', 'x'), (error: Error) => !error.message.includes('secret'));
  assert.equal(redactProxyText('http://me:secret@p.example:1'), 'http://me:***@p.example:1');
});

test('host patterns: exact, *.domain (with the domain itself), globs, *', () => {
  assert.ok(hostMatches('*.t.me', 't.me'));
  assert.ok(hostMatches('*.t.me', 'web.t.me'));
  assert.ok(!hostMatches('*.t.me', 'nott.me'));
  assert.ok(hostMatches('x.com', 'X.com.'));
  assert.ok(!hostMatches('x.com', 'www.x.com'));
  assert.ok(hostMatches('*', 'anything.example'));
  assert.ok(hostMatches('cdn?.example.com', 'cdn1.example.com'));
  assert.ok(hostMatches('*cdn*', 'img.cdnhost.net'));
});

test('routes: the profile proxy, then the first matching rule, then proxy.default, then the system proxy; loopback stays direct', () => {
  const config = { ...issue23(), profiles: { 'xhs-a': { proxy: 'socks5://10.0.0.2:1080' }, 'xhs-b': {} } };
  assert.deepEqual(describeRoute(routeFor(config, DEFAULT_PROFILE, 'https://t.me/s/durov')), { proxy: 'http://127.0.0.1:7890', via: 'proxy.rules[0]' });
  assert.deepEqual(describeRoute(routeFor(config, DEFAULT_PROFILE, 'https://linux.do/')), { proxy: 'direct', via: 'proxy.rules[1]' });
  assert.deepEqual(describeRoute(routeFor(config, DEFAULT_PROFILE, 'https://www.smzdm.com/')), { proxy: 'direct', via: 'proxy.default' });
  assert.deepEqual(describeRoute(routeFor(config, 'xhs-a', 'https://linux.do/')), { proxy: 'socks5://10.0.0.2:1080', via: 'profile proxy' });
  assert.deepEqual(describeRoute(routeFor(config, 'xhs-b', 'https://t.me/')), { proxy: 'http://127.0.0.1:7890', via: 'proxy.rules[0]' });
  assert.equal(routeFor(config, 'xhs-a', 'http://127.0.0.1:9510/home').via, 'loopback');
  assert.equal(routeFor({}, DEFAULT_PROFILE, 'https://example.com/').via, 'system');
});

test('the PAC script decides like routeFor, and a pattern cannot inject code', () => {
  const config = issue23();
  const settings = profileSettings(config);
  const script = pacScript(settings.rules, 'DIRECT');
  for (const url of ['https://t.me/s/durov', 'https://web.telegram.org/', 'https://old.reddit.com/r/x', 'https://linux.do/t/1', 'https://intra.corp.example/', 'https://www.smzdm.com/', 'https://x.com/home', 'https://notx.com/', 'http://localhost:9510/', 'http://127.0.0.1:9510/home']) {
    const route = routeFor(config, DEFAULT_PROFILE, url);
    assert.equal(runPac(script, url), pacAnswer(route.server), url);
  }
  assert.throws(() => profileSettings({ proxy: { rules: [{ match: ['a.com");alert(1);("'], server: 'direct' }] } }), ProfileConfigError);
  assert.throws(() => profileSettings({ proxy: { rules: [{ match: ['https://a.com'], server: 'direct' }] } }), ProfileConfigError);
  assert.throws(() => profileSettings({ proxy: { rules: [{ match: ['a.com:443'], server: 'direct' }] } }), ProfileConfigError);
  assert.throws(() => profileSettings({ proxy: { rules: [{ match: ['a.com'], server: 'system' }] } }), ProfileConfigError);
});

test('plans: system untouched when nothing is set; rules become PAC with the fallback; the system answer is written in', () => {
  assert.deepEqual(proxyPlan({}, DEFAULT_PROFILE), { mode: 'system' });
  assert.deepEqual(proxyPlan({ proxy: { default: 'direct' } }, DEFAULT_PROFILE), { mode: 'direct' });
  assert.equal(proxyPlan({ proxy: { default: 'http://p:1' } }, DEFAULT_PROFILE).mode, 'fixed');
  const pac = proxyPlan(issue23(), DEFAULT_PROFILE);
  assert.equal(pac.mode, 'pac');
  // Rules with no default fall back to the system proxy: its answer when Waymark started is used.
  const rules = { proxy: { rules: [{ match: '*.t.me', server: 'http://127.0.0.1:7890' }] } };
  assert.throws(() => proxyPlan(rules, DEFAULT_PROFILE), ProfileConfigError);
  const withSystem = proxyPlan(rules, DEFAULT_PROFILE, 'PROXY 127.0.0.1:7980');
  assert.equal(withSystem.mode, 'pac');
  assert.equal(runPac((withSystem as { script: string }).script, 'https://example.com/'), 'PROXY 127.0.0.1:7980');
  assert.equal(runPac((withSystem as { script: string }).script, 'https://t.me/'), 'PROXY 127.0.0.1:7890');
  // Something that is not a PAC answer is not written into the script.
  assert.equal(runPac((proxyPlan(rules, DEFAULT_PROFILE, '"; evil(); "') as { script: string }).script, 'https://example.com/'), 'DIRECT');
  // A profile with its own proxy ignores the rules.
  assert.deepEqual(proxyPlan({ ...issue23(), profiles: { a: { proxy: 'direct' } } }, 'a'), { mode: 'direct' });
  assert.ok(usesProxy(issue23(), DEFAULT_PROFILE));
  assert.ok(!usesProxy({ proxy: { default: 'direct' } }, DEFAULT_PROFILE));
  assert.ok(!usesProxy({ ...issue23(), profiles: { a: { proxy: 'direct' } } }, 'a'));
});

test('profiles: names checked, default reserved, unknown names listed, folders under the profile root', () => {
  const config = { profiles: { 'xhs-a': { label: '小红书 A', color: '#e03131' }, 'xhs-b': { userDataDir: './elsewhere/b' } } };
  assert.deepEqual(profileNames(config), ['default', 'xhs-a', 'xhs-b']);
  assert.equal(checkProfile(config, undefined), 'default');
  assert.equal(checkProfile(config, 'xhs-a'), 'xhs-a');
  assert.throws(() => checkProfile(config, 'xhs-c'), (error: Error) => error instanceof WaymarkError && error.code === 'USAGE' && /default, xhs-a, xhs-b/.test(error.message));
  assert.throws(() => checkProfile(config, '../x'), WaymarkError);
  for (const name of ['default', 'Upper', '../escape', 'a/b', 'x'.repeat(33)]) assert.throws(() => profileSettings({ profiles: { [name]: {} } }), ProfileConfigError, name);
  assert.throws(() => profileSettings({ profiles: { a: { color: 'red' } } }), ProfileConfigError);
  const root = join('/data', 'electron-profile');
  assert.equal(profileDir(config, 'default', root), root);
  assert.equal(profileDir(config, 'xhs-a', root), join(root, 'profiles', 'xhs-a'));
  assert.ok(profileDir(config, 'xhs-b', root).endsWith(join('elsewhere', 'b')));
  const listed = describeProfiles(config, root);
  assert.equal(listed[1].label, '小红书 A');
  assert.equal(listed[1].color, '#e03131');
  assert.ok(listed[2].color, 'a colour is picked when none is given');
  assert.equal(listed[0].proxy, 'system');
});

test('credentials are found by host and port, and never shown', () => {
  const config = { profiles: { a: { proxy: 'http://user:s3cret@10.0.0.9:3128' } }, proxy: { default: 'https://ops:pw@gw.example:8443' } };
  assert.deepEqual(proxyCredentials(config).get('10.0.0.9:3128'), { username: 'user', password: 's3cret' });
  assert.deepEqual(proxyCredentials(config).get('gw.example:8443'), { username: 'ops', password: 'pw' });
  const shown = JSON.stringify([describeProfiles(config, '/p'), describeRoute(routeFor(config, 'a', 'https://example.com/')), describeServer(profileSettings(config).fallback)]);
  assert.ok(!shown.includes('s3cret') && !shown.includes(':pw@'), shown);
  assert.ok(shown.includes('user:***@10.0.0.9:3128'));
});
