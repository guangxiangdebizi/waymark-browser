import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alignGeo, hostGeo, type EgressGeo } from '../src/browser/network/egressGeo.js';
import { launchIdentity, previewPersona } from '../src/browser/persona/identityLaunch.js';
import { identityDir } from '../src/browser/persona/IdentityResolver.js';
import { geoForCountry, geoForRegion, peekPersona } from '../src/browser/persona/PersonaCatalog.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #318: the services that name a time zone refuse an address that asks too often. The one that still answers names a country, and a country is no time zone.

const HOST = hostGeo('en-US', 'America/New_York');
const PRINCETON = { ip: '198.51.100.7', country: 'US', timezone: 'America/New_York', loc: '40.3487,-74.6593' };
const US = '当前 IP：198.51.100.7  来自于：美国 新泽西州 普林斯顿  example.net';

/** A profile that is started again and again; `answers` says which services speak. */
async function account(settings: Record<string, unknown>, run: (start: (answers: { domestic?: string; international?: object }, host?: typeof HOST, node?: string) => Promise<{ zone: string; country: string; at: unknown; alignment: string }>, config: AppConfig) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'wm-318-'));
  const config = { browser: { userDataDir: root }, network: { checkEgress: true }, profiles: { shop: settings } } as unknown as AppConfig;
  try {
    await run(async ({ domestic, international }, host = HOST, node) => {
      const read = async (url: string) => {
        const answer = url.includes('ipip') ? domestic : international ? JSON.stringify(international) : '{"status":429,"error":{"title":"Rate limit hit"}}';
        if (answer === undefined) throw new Error('timed out');
        return answer;
      };
      const { identity, alignment } = await launchIdentity({ config, profile: 'shop', engine: 'electron', read, host, budgetMs: 300, ...(node ? { poolRegion: () => 'US', poolNode: () => node } : {}) });
      assert(identity.mode === 'persona');
      const { geo } = identity.persona;
      return { zone: geo.timezone, country: geo.country, at: geo.coords, alignment };
    }, config);
  } finally { removeDir(root); }
}

for (const geo of ['auto', 'domestic', 'international'] as const) {
  test(`an account measured in New York stays there when only the country is known (geo: ${geo})`, async () => {
    await account({ geo }, async (start, config) => {
      // "domestic" never names a zone, so there it is the first start that takes this computer's own.
      const first = await start({ domestic: US, international: PRINCETON });
      assert.deepEqual([first.zone, first.country], ['America/New_York', 'US']);
      if (geo !== 'domestic') assert.ok(first.at, 'near the city that was echoed');
      // This computer is somewhere else by now, so nothing but the earlier measurement can say New York.
      const elsewhere = hostGeo('de-DE', 'Europe/Berlin');
      for (let n = 0; n < 3; n++) assert.deepEqual(await start({ domestic: US }, elsewhere), geo === 'international' ? { ...first, alignment: 'unverified' } : first, `start ${n + 2}`);
      const stored = peekPersona('shop', identityDir(config, 'shop'));
      const egress: EgressGeo = { domestic: { ip: '198.51.100.7', country: 'US' }, international: null, mismatch: null, observedAt: '2026-12-26T04:00:00.000Z' };
      assert.equal(previewPersona({ config, profile: 'shop', host: elsewhere, stored, egress }).geo.timezone, 'America/New_York', 'nor does the list of profiles announce a move');
      if (geo === 'auto') assert.equal((await start({ domestic: '当前 IP：203.0.113.9  来自于：日本 东京' }, elsewhere)).zone, 'Asia/Tokyo', 'another country is a move');
    });
  });
}

test('a first start that hears only the country: this computer\'s zone on its own line, the main zone behind a proxy or where this computer lies elsewhere', async () => {
  const first = async (settings: Record<string, unknown>, host = HOST) => { let zone = ''; await account(settings, async start => { zone = (await start({ domestic: US }, host)).zone; }); return zone; };
  assert.equal(await first({}), 'America/New_York');
  assert.equal(await first({ proxy: 'direct' }), 'America/New_York');
  assert.equal(await first({ proxy: 'http://127.0.0.1:9' }), 'America/Los_Angeles', 'where a proxy leaves, this computer\'s zone says nothing');
  assert.equal(await first({}, hostGeo('zh-CN', 'Asia/Shanghai')), 'America/Los_Angeles');
  // Behind it the full answer decides, and holds from then on.
  await account({ proxy: 'http://127.0.0.1:9' }, async start => {
    assert.equal((await start({ domestic: US })).zone, 'America/Los_Angeles');
    assert.equal((await start({ domestic: US, international: PRINCETON })).zone, 'America/New_York');
    assert.equal((await start({ domestic: US })).zone, 'America/New_York');
  });
});

test('through a pool node what was measured holds for that node, its point included, and not for another', async () => {
  await account({ proxy: 'pool:region:US' }, async start => {
    const measured = await start({ international: PRINCETON }, HOST, 'US 01');
    assert.equal(measured.zone, 'America/New_York');
    assert.deepEqual(await start({ domestic: US }, HOST, 'US 01'), measured);
    assert.equal((await start({ domestic: US }, HOST, 'US 02')).zone, 'America/Los_Angeles', 'nobody measured where this one leaves');
  });
});

test('a country without a time zone replaces no other source, and one with a time zone always counts', () => {
  const side = { ip: '198.51.100.7', country: 'US' }, egress = (more = {}): EgressGeo => ({ domestic: { ...side, ...more }, international: null, mismatch: null, observedAt: '' });
  const at = (current: ReturnType<typeof geoForRegion>, seen = egress(), ownLine = true) => alignGeo({ setting: 'auto', egress: seen, host: HOST, current, ownLine }).geo;
  const chicago = geoForCountry('US', 'America/Chicago', 'ip')!;
  assert.equal(at(chicago), chicago);
  assert.equal(at(geoForCountry('US', 'America/Chicago', 'node')!).timezone, 'America/New_York', 'a zone from a label was not measured');
  assert.equal(at(chicago, egress({ timezone: 'America/Denver' })).timezone, 'America/Denver');
  assert.equal(at(chicago, egress({ timezone: 'Nowhere/City' })), chicago, 'nor is a word that is no time zone one');
  assert.equal(at(geoForCountry('CA', 'America/Vancouver', 'ip')!).timezone, 'America/New_York', 'measured in another country');
});
