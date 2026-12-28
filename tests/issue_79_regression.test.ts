import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { hostGeo } from '../src/browser/network/egressGeo.js';
import { idleEcho } from '../src/browser/network/idleEcho.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { loadOrCreatePersona, personaFile } from '../src/browser/persona/PersonaCatalog.js';
import { runtimeStateOf } from '../src/browser/session/profileCookieJar.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { checkLanguages, identitySettings, ProfileConfigError } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = () => mkdtempSync(join(tmpdir(), 'wm-79-'));
const chromium = findEngineExecutable('chromium', 'auto');
const write = (file: string, profiles: Record<string, unknown>, more: Record<string, unknown> = {}) => writeFileSync(file, JSON.stringify({ ...more, profiles }));

/** A server-mode instance whose profiles come from `settings.json`, with no egress checks. */
async function instance(root: string, profiles: Record<string, unknown>) {
  const settingsFile = join(root, 'settings.json');
  write(settingsFile, profiles, { uiLanguage: 'en' });
  const form = join(root, 'form.json');
  writeFileSync(form, JSON.stringify({ settingsFile, browser: { headless: true, userDataDir: join(root, 'data'), restoreWorkspace: false, settleMs: 20 }, audit: { directory: join(root, 'audit'), captureScreenshots: false } }));
  const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
  config.network = { ...config.network!, checkEgress: false };
  const audit = new AuditLog(config.audit.directory);
  const capabilities = await createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  return { config, settingsFile, runtime, state: runtimeStateOf<RuntimeState>(runtime)!, close: async () => { await runtime.close(); await capabilities.close?.(); } };
}
type Row = Awaited<ReturnType<BrowserRuntime['profiles']>>[number];
const row = async (runtime: BrowserRuntime, name: string) => (await runtime.profiles(name))[0] as Row;

test('#79: configure sets engine, persona and languages; empty values go back; mistakes change nothing', async () => {
  const root = temp();
  const { config, settingsFile, runtime, state, close } = await instance(root, { a: { label: 'A' } });
  try {
    const result = await runtime.reconfigureProfile('dy-ops2', { engine: 'chrome', persona: 'on', geo: 'CN', languages: 'zh-cn, zh ,ja-JP' });
    assert.equal(result.configured, true);
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')).profiles, { a: { label: 'A' }, 'dy-ops2': { engine: 'chrome', persona: 'on', geo: 'CN', languages: ['zh-cn', 'zh', 'ja-JP'] } });
    assert.deepEqual(identitySettings(config, 'dy-ops2'), { persona: 'on', geo: 'CN', languages: ['zh-CN', 'zh', 'ja-JP'] });
    assert.equal(state.externalEngines.chooseExternal('dy-ops2', 'https://example.com/', false), 'chrome');
    for (const bad of [{ persona: 'maybe' }, { languages: ['not a tag'] }, { languages: 5 }, { engine: 'netscape' }, { userDataDir: '/tmp/x' }]) await assert.rejects(runtime.reconfigureProfile('dy-ops2', bad as never), JSON.stringify(bad));
    assert.equal(identitySettings(config, 'dy-ops2').persona, 'on');
    await runtime.reconfigureProfile('dy-ops2', { persona: '', languages: [] });
    assert.deepEqual(identitySettings(config, 'dy-ops2'), { persona: 'auto', geo: 'CN' });
    for (const bad of [[], 'zh-CN', ['zh', 1], ['zh_CN'], Array(11).fill('en')]) assert.throws(() => checkLanguages(bad, 'profiles.a.languages'), ProfileConfigError);
  } finally { await close(); removeDir(root); }
});

test('#79: an edit of the settings file is seen by the next listing, without a restart and without losing other edits', async () => {
  const root = temp();
  const { config, settingsFile, runtime, state, close } = await instance(root, { us: { geo: 'US' }, gone: {}, keep: { label: 'Keep' } });
  try {
    loadOrCreatePersona('us', join(root, 'data', 'profiles', 'us'), { region: 'US' });
    assert.equal((await row(runtime, 'us')).persona?.timezone, 'America/Los_Angeles');
    const stored = readFileSync(personaFile(join(root, 'data', 'profiles', 'us')));

    write(settingsFile, { us: { geo: 'DE' }, keep: { label: 'Keep' }, added: { geo: 'BR' } });
    const after = await row(runtime, 'us');
    assert.deepEqual([after.persona?.timezone, after.persona?.locale], ['Europe/Berlin', 'de-DE']);
    assert(readFileSync(personaFile(join(root, 'data', 'profiles', 'us'))).equals(stored), 'the listing still writes nothing');
    assert.equal((await row(runtime, 'added')).persona?.timezone, 'America/Sao_Paulo');
    await assert.rejects(runtime.profiles('gone'), /Unknown profile/);

    // A live change starts from the file as it is now: the edit beside it survives.
    write(settingsFile, { us: { geo: 'JP' }, keep: { label: 'Edited' }, added: { geo: 'BR' } });
    await runtime.reconfigureProfile('added', { color: '#123456' });
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')).profiles, { us: { geo: 'JP' }, keep: { label: 'Edited' }, added: { geo: 'BR', color: '#123456' } });
    assert.equal(identitySettings(config, 'us').geo, 'JP');

    writeFileSync(settingsFile, '{ "profiles": { "us": ');
    assert.equal((await row(runtime, 'us')).persona?.timezone, 'Asia/Tokyo', 'a half-written file changes nothing');
    assert.match(String((runtime.settingsProvenance() as { reloadError?: string }).reloadError), /JSON/);
    write(settingsFile, { us: { geo: 'ZZ' } });
    assert.equal((await row(runtime, 'us')).persona?.timezone, 'Asia/Tokyo');
    assert.match(String((runtime.settingsProvenance() as { reloadError?: string }).reloadError), /profiles\.us\.geo/);
    write(settingsFile, { us: { geo: 'KR' }, pooled: { proxy: 'pool:auto' } });
    assert.equal((await row(runtime, 'us')).persona?.timezone, 'Asia/Seoul');
    assert.equal((runtime.settingsProvenance() as { reloadError?: string }).reloadError, undefined);
    assert.equal((await row(runtime, 'pooled')).proxy, 'pool:auto', 'a new managed-pool profile is there without a restart');
    assert.equal(state.pool?.routeOf('pooled'), 'auto', 'and the pool knows it');
  } finally { await close(); removeDir(root); }
});

test('#79: an idle profile whose geo went from a country to auto is asked about over its own route', async () => {
  const root = temp();
  identityLedger.clear();
  try {
    const dir = join(root, 'profiles', 'p');
    loadOrCreatePersona('p', dir, { region: 'US' });
    const asked: string[] = [];
    const listing = async (geo: string, answer: Record<string, string> | undefined) => {
      const config = { browser: { userDataDir: root }, network: { checkEgress: true }, profiles: { p: { geo, proxy: 'http://127.0.0.1:9' } } } as unknown as AppConfig;
      const report = new ProfileReport(config, {
        counts: async () => new Map(), route: () => undefined, sessionFetch: () => undefined, openContext: () => undefined,
        idleEcho: async profile => answer && { read: async url => { asked.push(profile); return url.includes('ipinfo') ? JSON.stringify(answer) : ''; } }
      });
      return (await report.list('p'))[0];
    };
    assert.equal((await listing('US', { ip: '198.51.100.7', country: 'JP' })).persona?.timezone, 'America/Los_Angeles');
    assert.deepEqual(asked, [], 'an explicit country needs no answer');
    const auto = await listing('auto', { ip: '198.51.100.7', country: 'US', timezone: 'America/New_York' });
    assert.deepEqual([auto.persona?.timezone, auto.geoAlignment, auto.running], ['America/New_York', 'aligned', false]);
    assert.equal((await listing('auto', undefined)).geoAlignment, 'unverified', 'no answer is not reported as aligned');
    assert.equal(JSON.parse(readFileSync(personaFile(dir), 'utf8')).geo.timezone, 'America/Los_Angeles');
  } finally { identityLedger.clear(); removeDir(root); }
});

test('#79: the idle echo goes through the profile\'s proxy, bounded and without following it elsewhere', async () => {
  const seen: string[] = [];
  const proxy = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url?.endsWith('/big')) res.end('x'.repeat(9000));
    else if (req.url?.endsWith('/moved')) { res.writeHead(302, { location: 'http://127.0.0.1:1/' }); res.end(); }
    else res.end('{"ip":"203.0.113.5"}');
  });
  proxy.on('connect', (req, socket) => { seen.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const read = idleEcho({ proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` }, 2000);
    assert.equal(await read('http://echo.example/ok'), '{"ip":"203.0.113.5"}');
    await assert.rejects(read('http://echo.example/big'), /too long/);
    await assert.rejects(read('http://echo.example/moved'), /HTTP 302/);
    await assert.rejects(read('https://echo.example/tls'), /CONNECT with 502/);
    assert.deepEqual(seen, ['GET http://echo.example/ok', 'GET http://echo.example/big', 'GET http://echo.example/moved', 'CONNECT echo.example:443']);
  } finally { proxy.close(); }
});

test('#79: languages override the list, not the place: a Japanese exit keeps Asia/Tokyo and presents zh-CN first', async () => {
  const root = temp();
  try {
    const languages = ['zh-CN', 'zh', 'ja-JP'];
    const config = { browser: { userDataDir: root }, network: { checkEgress: true }, profiles: { jp: { geo: 'auto', languages }, host: { geo: 'host', languages } } } as unknown as AppConfig;
    const read = async (url: string) => url.includes('ipinfo') ? '{"ip":"203.0.113.5","country":"JP","timezone":"Asia/Tokyo"}' : '';
    const launch = async (profile: string) => { const { identity } = await launchIdentity({ config, profile, engine: 'chrome', read, host: hostGeo('en-US', 'America/New_York'), budgetMs: 500 }); assert(identity.mode === 'persona'); return identity.persona.geo; };
    const jp = await launch('jp');
    assert.deepEqual([jp.country, jp.timezone, jp.locale, jp.languages, jp.acceptLanguage], ['JP', 'Asia/Tokyo', 'zh-CN', languages, 'zh-CN,zh;q=0.9,ja-JP;q=0.8']);
    assert.equal(JSON.parse(readFileSync(personaFile(join(root, 'profiles', 'jp')), 'utf8')).geo.locale, 'ja-JP', 'the stored geo keeps the place\'s own languages');
    const host = await launch('host');
    assert.deepEqual([host.timezone, host.languages], ['America/New_York', languages]);
    assert.notEqual(host.source, 'host', 'so that the engines apply the list');
  } finally { removeDir(root); }
});

test('#79: live in a real browser: open tabs keep a profile as it is; its next start has the new settings', { skip: chromium ? false : 'No Chromium on this host' }, async () => {
  const root = temp();
  const server = createServer((_req, res) => res.end('<title>79</title>'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const { settingsFile, runtime, close } = await instance(root, { a: { geo: 'JP', proxy: 'direct' } });
  const open = async (profile: string) => await runtime.tabs('new', undefined, url, { profile }) as { id: number };
  const presented = async (id: number) => await (await runtime.getPage(id)).evaluate(() => [Intl.DateTimeFormat().resolvedOptions().timeZone, ...navigator.languages]);
  try {
    const first = await open('a');
    assert.deepEqual(await presented(first.id), ['Asia/Tokyo', 'ja-JP', 'ja', 'en-US', 'en']);
    write(settingsFile, { a: { geo: 'JP', proxy: 'direct', languages: ['zh-CN', 'zh', 'ja-JP'] }, b: { geo: 'BR', proxy: 'direct' } });
    const second = await open('b');
    assert.deepEqual(await presented(second.id), ['America/Sao_Paulo', 'pt-BR', 'pt', 'en-US', 'en'], 'a profile added to the file opens at once');
    const listed = await row(runtime, 'a') as Row & { settingsPending?: { changed: string[]; appliesWhen: string; nextGeo?: { locale: string } } };
    assert.deepEqual([listed.persona?.locale, listed.settingsPending?.changed, listed.settingsPending?.appliesWhen, listed.settingsPending?.nextGeo?.locale], ['ja-JP', ['languages'], 'tabs-closed', 'zh-CN']);
    assert.deepEqual(await presented(first.id), ['Asia/Tokyo', 'ja-JP', 'ja', 'en-US', 'en'], 'the open tab is untouched');
    await assert.rejects(runtime.reconfigureProfile('a', { label: 'x' }), /when its tabs are closed/);
    await runtime.tabs('close', first.id);
    const again = await open('a');
    assert.deepEqual(await presented(again.id), ['Asia/Tokyo', 'zh-CN', 'zh', 'ja-JP']);
    assert.equal('settingsPending' in await row(runtime, 'a'), false);
    assert.equal(existsSync(join(root, 'data', 'profiles', 'b')), true);
  } finally { await close(); server.close(); removeDir(root); }
});

test('#79: a profile configured live with engine chrome and persona on starts in Google Chrome with its Persona', { skip: findEngineExecutable('chrome') ? false : 'No Google Chrome on this host' }, async () => {
  const root = temp();
  const { runtime, close } = await instance(root, {});
  try {
    await runtime.reconfigureProfile('dy-ops2', { engine: 'chrome', persona: 'on', geo: 'CN', proxy: 'direct' });
    const tab = await runtime.tabs('new', undefined, 'about:blank', { profile: 'dy-ops2' }) as { id: number; engine?: string };
    assert.equal(tab.engine, 'chrome');
    assert.equal(existsSync(join(root, 'data', 'profiles', 'dy-ops2', 'engine-chrome')), true);
    const listed = await row(runtime, 'dy-ops2');
    assert.deepEqual([listed.identity.mode, listed.identity.reason, listed.identity.engine, listed.persona?.timezone], ['persona', 'config-on', 'chrome', 'Asia/Shanghai']);
  } finally { await close(); removeDir(root); }
});
