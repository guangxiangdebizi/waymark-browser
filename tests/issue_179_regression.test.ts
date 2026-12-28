import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alignGeo, hostGeo, parseDomesticEcho, type EgressGeo } from '../src/browser/network/egressGeo.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import { parseSubscription, regionOfSelector } from '../src/browser/network/subscriptions.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { geoForRegion, personaFile } from '../src/browser/persona/PersonaCatalog.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #179: what a provider calls a node is a label. Where the node leaves is measured, and that decides.

const HOST = hostGeo('zh-CN', 'Asia/Shanghai');
const seen = (domestic: EgressGeo['domestic'], international: EgressGeo['international']): EgressGeo => ({ domestic, international, mismatch: null, observedAt: '2026-12-23T00:00:00.000Z' });
const HK = { ip: '198.51.100.7', country: 'HK', timezone: 'Asia/Hong_Kong' };
const place = (egress: EgressGeo | undefined, more: Partial<Parameters<typeof alignGeo>[0]> = {}) => {
  const { geo, alignment } = alignGeo({ setting: 'auto', poolRegion: 'JP', poolNode: 'Tokyo 01', egress, host: HOST, current: geoForRegion('CN'), ...more });
  return [geo.country, geo.timezone, geo.locale, alignment];
};

test('a node flagged UM is a node in the United States', async () => {
  const [flag, text, own] = parseSubscription('proxies:\n' + [
    '{name: "\u{1F1FA}\u{1F1F2} LA 01", type: ss, server: 192.0.2.1, port: 443, cipher: aes-128-gcm, password: x}',
    '{name: "LA 02", region: um, type: ss, server: 192.0.2.2, port: 443, cipher: aes-128-gcm, password: x}',
    '{name: "\u{1F1EF}\u{1F1F5} Tokyo 01", type: ss, server: 192.0.2.3, port: 443, cipher: aes-128-gcm, password: x}'
  ].map(line => `  - ${line}`).join('\n'));
  assert.deepEqual([flag.region, text.region, own.region], ['US', 'US', 'JP']);
  assert.equal(regionOfSelector('region:UM'), 'US', 'a choice made while it was called UM still finds nodes');
  assert.deepEqual(place(undefined, { poolRegion: flag.region, poolNode: flag.name }), ['US', 'America/Los_Angeles', 'en-US', 'aligned']);
});

test('a measured exit decides over the label, also when the two echoes disagree or one cannot name a country', () => {
  const hongKong = ['HK', 'Asia/Hong_Kong', 'zh-HK', 'aligned'];
  assert.deepEqual(place(seen({ ip: HK.ip, country: 'HK' }, HK)), hongKong);
  // Both of these gave ja-JP and Asia/Tokyo: "split" was taken for "not measured".
  assert.deepEqual(place(seen({ ip: '198.51.100.8' }, HK)), hongKong, 'another address without a country beside a clear answer');
  assert.deepEqual(place(seen({ ip: '203.0.113.9', country: 'CN' }, HK)), hongKong, 'Chinese sites are sent another way: most sites see the node');
  assert.deepEqual(place(seen({ ip: '198.51.100.8', country: 'HK' }, { ip: '198.51.100.7' })), hongKong, 'the one side that names a country');
  assert.deepEqual(place(seen({ ip: HK.ip }, null)), ['JP', 'Asia/Tokyo', 'ja-JP', 'aligned'], 'an address alone says no place: the label stays');
  // Without a pool node, which side a site sees is still unknown.
  assert.equal(place(seen({ ip: '203.0.113.9', country: 'CN' }, HK), { poolRegion: undefined, poolNode: undefined })[3], 'ambiguous-split-egress');
});

test('a node labelled JP that exits in Hong Kong: Hong Kong from the next start on, and also when a later measurement fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-179-'));
  try {
    const config = { browser: { userDataDir: root }, network: { checkEgress: true }, profiles: { shop: {} } } as unknown as AppConfig;
    let online = false, node = 'Tokyo 01';
    const read = async (url: string) => {
      if (!online) throw new Error('timed out');
      return url.includes('ipip') ? '当前 IP：198.51.100.8  来自于：' : JSON.stringify(HK);
    };
    const start = async () => {
      const { identity, alignment } = await launchIdentity({ config, profile: 'shop', engine: 'electron', read, host: HOST, budgetMs: 300, poolRegion: () => 'JP', poolNode: () => node });
      assert(identity.mode === 'persona');
      const { visitorId, screen, geo } = identity.persona;
      return { place: [geo.country, geo.timezone, geo.languages[0], alignment], device: JSON.stringify([visitorId, screen]) };
    };
    const first = await start();
    assert.deepEqual(first.place, ['JP', 'Asia/Tokyo', 'ja-JP', 'aligned'], 'nothing measured yet: the label');
    online = true;
    const second = await start();
    assert.deepEqual(second.place, ['HK', 'Asia/Hong_Kong', 'zh-HK', 'aligned']);
    assert.equal(second.device, first.device, 'the device stays, only the place follows the exit');
    online = false;
    assert.deepEqual((await start()).place, ['HK', 'Asia/Hong_Kong', 'zh-HK', 'aligned'], 'one failed measurement does not bring the label back');
    assert.equal(JSON.parse(readFileSync(personaFile(join(root, 'profiles', 'shop')), 'utf8')).geo.via, 'Tokyo 01');
    node = 'Tokyo 02';
    assert.deepEqual((await start()).place, ['JP', 'Asia/Tokyo', 'ja-JP', 'aligned'], 'another node that nobody measured has only its label');
  } finally { removeDir(root); }
});

test('the profile report shows the label beside the exit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-179-report-'));
  identityLedger.clear();
  try {
    const config = { mode: 'desktop', browser: { userDataDir: root }, network: { checkEgress: true, checkDns: false }, profiles: { shop: {}, plain: {} } } as unknown as AppConfig;
    let online = true;
    const report = (withEcho: boolean) => new ProfileReport(config, {
      counts: async () => new Map(), openContext: () => undefined,
      route: profile => profile === 'shop' ? 'Tokyo 01' : undefined, region: profile => profile === 'shop' ? 'JP' : undefined,
      sessionFetch: () => withEcho ? (async (url: string | URL | Request) => { if (!online) throw new Error('offline'); return new Response(String(url).includes('ipip') ? '当前 IP：198.51.100.8  来自于：' : JSON.stringify(HK)); }) as typeof fetch : undefined
    });
    const of = async (withEcho = true) => new Map((await report(withEcho).list()).map(item => [item.name, item]));
    const measured = await of();
    const { observedAt, ...exit } = measured.get('shop')!.nodeExit!;
    assert.deepEqual(exit, { node: 'Tokyo 01', label: 'JP', measured: 'HK', status: 'mismatch' });
    assert.ok(observedAt);
    assert.equal('nodeExit' in measured.get('plain')!, false);
    online = false;
    assert.deepEqual((await of()).get('shop')!.nodeExit, { node: 'Tokyo 01', label: 'JP', status: 'unknown' });
  } finally { identityLedger.clear(); removeDir(root); }
});

test('the domestic echo names Macau as Macau, not as China', () => {
  assert.equal(parseDomesticEcho('当前 IP：192.0.2.1  来自于：中国 澳门')?.country, 'MO');
  assert.equal(parseDomesticEcho('当前 IP：192.0.2.1  来自于：中国 上海')?.country, 'CN');
});
