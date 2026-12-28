import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import type { AuditLog } from '../src/audit/AuditLog.js';
import { recordApplied } from '../src/browser/engine/stealthChromium.js';
import { TRACE_URL, hostGeo } from '../src/browser/network/egressGeo.js';
import { openExits, type ExitMemory } from '../src/browser/network/exits.js';
import { sharedExits } from '../src/browser/network/sharedExits.js';
import { dueReason, exitMoved, markExits, notePresented, routeOf } from '../src/browser/persona/deviceRotation.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { personaFile, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import { watchIdentityApplications } from '../src/browser/persona/runtimePersona.js';
import type { ProfileOptions } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// #342: persona.json and the ledger entry of a start held the address a device had left through. The file has a mark of
// it now, which tells another exit and names none, and the ledger the short name the exit has everywhere else.

const HOST = hostGeo('en-US', 'America/New_York'), ADDRESS = /198\.51\.100|203\.0\.113|2001:db8/;
const roots: string[] = [];
after(() => { identityLedger.clear(); for (const root of roots) removeDir(root); });

const anon = { cookies: { anonymous: true }, device: { change: 'exit' } } as ProfileOptions;
/** One instance with its book of exits; `memory` is what an earlier run of it has kept. */
function instance(profiles: Record<string, ProfileOptions>, root = mkdtempSync(join(tmpdir(), 'wm-342-')), known?: ExitMemory) {
  if (!roots.includes(root)) roots.push(root);
  const config = { mode: 'desktop', network: { checkEgress: true }, browser: { userDataDir: root }, profiles } as unknown as AppConfig, book = openExits(config);
  let memory: ExitMemory | undefined;
  book.bind(known, next => { memory = structuredClone(next); });
  const file = (profile: string) => personaFile(join(root, 'profiles', profile)), stored = (profile: string) => JSON.parse(readFileSync(file(profile), 'utf8')) as DevicePersona;
  /** What a start does with the device: asks where it leaves, compares, and notes it. */
  const start = async (profile: string, answers: { trace?: string; service?: string }) => {
    const read = async (url: string) => {
      const ip = url === TRACE_URL ? answers.trace : url.includes('ipinfo') ? answers.service : undefined;
      if (!ip) throw new Error('no answer');
      return url === TRACE_URL ? `ip=${ip}\nloc=US\n` : JSON.stringify({ ip, country: 'US', timezone: 'America/New_York' });
    };
    const launched = await launchIdentity({ config, profile, engine: 'chrome', host: HOST, read, budgetMs: 500 }), { identity } = launched;
    assert(identity.mode === 'persona');
    const moved = exitMoved(config, identity.persona, launched.egress);
    if (!moved) notePresented(config, profile, routeOf(config, profile), launched.egress);
    return { moved, launched };
  };
  return { root, config, book, file, stored, start, memory: () => memory! };
}
/** persona.json as 0.38 left it. */
function asBefore({ file, stored }: ReturnType<typeof instance>, profile: string, ip: string, route = 'http://127.0.0.1:7001') {
  writeFileSync(file(profile), JSON.stringify({ ...stored(profile), presentedAt: '2026-12-25T08:00:00.000Z', exit: { route, ip } }));
}

test('#342: the file has no address, a new exit is still noticed, and the first start after the upgrade is none', async () => {
  const here = instance({ p: { ...anon, proxy: 'http://127.0.0.1:7001' } });
  await here.start('p', { trace: '198.51.100.1' });
  assert.doesNotMatch(readFileSync(here.file('p'), 'utf8'), ADDRESS);
  assert.deepEqual([(await here.start('p', { trace: '198.51.100.1' })).moved, (await here.start('p', { trace: '198.51.100.2' })).moved], [false, true]);

  asBefore(here, 'p', '198.51.100.1');
  assert.equal((await here.start('p', { trace: '198.51.100.2' })).moved, true, 'what 0.38 wrote is compared once more');
  asBefore(here, 'p', '198.51.100.1');
  assert.equal((await here.start('p', { trace: '198.51.100.1' })).moved, false, 'the same exit keeps its device');
  assert.doesNotMatch(readFileSync(here.file('p'), 'utf8'), ADDRESS, 'and then the address is gone');
  assert.deepEqual([here.stored('p').presentedAt, here.stored('p').exit], ['2026-12-25T08:00:00.000Z', { route: 'http://127.0.0.1:7001', seen: here.book.markOf('198.51.100.1') }]);
  assert.equal((await here.start('p', { trace: '198.51.100.2' })).moved, true);
  assert.equal(dueReason(here.config, 'p', 'http://127.0.0.1:7002'), 'exit', 'and another route is another exit without asking');
});

test('#342: every profile is rid of its address when the instance starts, also one that is never opened again', async () => {
  const before = instance({ p: { ...anon, proxy: 'http://127.0.0.1:7001' }, q: { proxy: 'http://127.0.0.1:7001' }, untouched: {} });
  for (const name of ['p', 'q']) { await before.start(name, { trace: '198.51.100.1' }); asBefore(before, name, '198.51.100.1'); }
  const here = instance(before.config.profiles!, before.root, before.memory());
  markExits(here.config);
  for (const name of ['p', 'q']) assert.doesNotMatch(readFileSync(here.file(name), 'utf8'), ADDRESS, name);
  assert.deepEqual([(await here.start('p', { trace: '198.51.100.1' })).moved, (await here.start('p', { trace: '198.51.100.9' })).moved], [false, true]);
  assert.throws(() => here.stored('untouched'), 'and makes no device for a profile that has none');
});

test('#342: a line with IPv6 shows one site the one address and the next site the other, and has not moved for that', async () => {
  const here = instance({ p: { ...anon, proxy: 'http://127.0.0.1:7001' } });
  assert.equal((await here.start('p', { trace: '2001:db8:7:1::5', service: '198.51.100.1' })).moved, false);
  // The place is known now, so only Cloudflare is asked, and it sees the IPv6 address.
  assert.equal((await here.start('p', { trace: '2001:db8:7:1::5' })).moved, false);
  assert.equal((await here.start('p', { trace: '2001:db8:7:1:aaaa::9' })).moved, false, 'nor does it by the address that a computer takes anew each day');
  assert.equal((await here.start('p', { trace: '198.51.100.1' })).moved, false);
  assert.equal((await here.start('p', { trace: '198.51.100.2' })).moved, true);
  assert.equal((await here.start('p', { trace: '2001:db8:9:1::5' })).moved, true);
  assert.deepEqual(Object.keys(here.stored('p').exit!.seen!).sort(), ['v4', 'v6']);
});

test('#342: what another Waymark has marked says nothing about this one', async () => {
  const there = instance({ p: { ...anon, proxy: 'http://127.0.0.1:7001' } });
  await there.start('p', { trace: '198.51.100.1' });
  // The folder of the profile came from another computer, so nobody knows where the device was.
  const here = instance(there.config.profiles!, there.root);
  assert.equal((await here.start('p', { trace: '198.51.100.2' })).moved, false);
  assert.equal((await here.start('p', { trace: '198.51.100.3' })).moved, true, 'from here on this one does');
});

test('#342: the ledger names the exit as the listing of shared exits does, and the network record still has its address', async () => {
  const here = instance({ p: { ...anon, proxy: 'http://127.0.0.1:7001' }, q: { proxy: 'http://127.0.0.1:7002' } }), events: Array<{ action: string; detail: { device?: { exit?: unknown } } }> = [];
  const stop = watchIdentityApplications({ record: (event: (typeof events)[number]) => { events.push(event); } } as unknown as AuditLog);
  try {
    await here.start('q', { trace: '198.51.100.1' });
    const { launched } = await here.start('p', { trace: '198.51.100.1' }), route = routeOf(here.config, 'p');
    recordApplied('p', 'chrome', launched, '159.0.8154.112', { config: here.config, route, egress: launched.egress });
    const { id } = sharedExits(here.config, here.book).get('p')!;
    assert.deepEqual(events.map(({ action, detail }) => [action, detail.device?.exit]), [['persona.applied', { route: 'http://127.0.0.1:7001', id }]]);
    assert.doesNotMatch(JSON.stringify(events), ADDRESS);
    assert.equal(identityLedger.latest('p')?.exitAddress, '198.51.100.1');
  } finally { stop(); }
});
