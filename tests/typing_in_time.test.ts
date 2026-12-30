import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Actor } from '../src/audit/Actor.js';
import { paceInTime, resolveCadenceOptions } from '../src/capabilities/providers/typingCadence.js';
import { createToolWrapper } from '../src/mcp/pipeline.js';
import { refOf } from './fixtures/perception.js';
import { installed, netRuntime } from './fixtures/netRuntime.js';

// Seen on 2026-12-29: nine fields with 1,284 characters, typed at the pace of a person, ran into the limit of 120 s and
// left half a form behind. That it could not be finished was certain before the first key.
const PAGE = '<!doctype html><title>Apply</title><form>' + ['Name', 'Site', 'About', 'Why'].map((name, i) => `<p><label>${name} ${i < 2 ? '<input' : '<textarea rows=6'} aria-label="${name}">${i < 2 ? '' : '</textarea>'}</label>`).join('') + '</form>';
const said = (text: string) => JSON.parse(text.startsWith('[UNTRUSTED') ? text.split('\n').slice(1, -2).join('\n') : text) as { code?: string };
const ABOUT = 'Waymark is a browser for agents and for people. It is open source, and everybody can look at what it does, step by step. '.repeat(3).trim();
const WHY = 'People who download the installer should be able to see who made it; "unknown publisher" keeps them away.\nThe project earns no money.';

test('a form is filled within the time of the call, whatever the pace of the profile, and a pace that the call names holds', { timeout: 150_000, skip: !installed.length }, async t => {
  const server = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { runtime, audit, open } = await netRuntime(t, config => {
    config.safety = { ...config.safety, mode: 'off' };
    config.browser.inputRules = [{ origin: '*', tier: 'standard_web' }]; // typed as on a site, not as on a page of this computer
  });
  const page = await open(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const served = (defaultDeadlineMs: number) => createToolWrapper({ runtime, identities: {} as never, actorFor: () => ({ agent: 'codex', session: 's1', sessionSource: 'mcp', transport: 'mcp' }) as Actor, profile: 'full', defaultDeadlineMs })('act', async args => await runtime.act(args as never));
  const seen = (await runtime.snapshot(page)).text, refs = ['Name', 'Site', 'About', 'Why'].map(name => refOf(seen, new RegExp(`"${name}"`)));
  const values = ['Waymark', 'https://example.test/waymark', ABOUT, WHY], now = async () => (await runtime.evaluate(page, '[...document.forms[0].elements].map(field => field.value)') as { result: string[] }).result;
  const fields = refs.map((ref, i) => ({ ref, value: values[i] }));
  const tierOf = () => (audit.list(30, event => event.action === 'fill' && event.status !== 'started')[0].detail as { input: { typingTier: string; toType?: number } }).input;

  const reply = await served(20_000)({ page, kind: 'fill', fields });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.deepEqual(await now(), values);
  assert.notEqual(tierOf().typingTier, 'slow');
  assert.equal(tierOf().toType, undefined, 'nothing is left to type');

  // Enough time: the pace of the profile, as before.
  await served(120_000)({ page, kind: 'fill', fields: fields.slice(0, 1) });
  assert.equal(tierOf().typingTier, 'slow');

  // The caller asked for this pace, so it holds, and the reply says how far it came.
  const cut = said((await served(6000)({ page, kind: 'fill', fields: [{ ...fields[2], value: ABOUT + '.' }], speed: 'slow' })).content[0].text!);
  assert.equal(cut.code, 'TIMEOUT');
  assert.equal(tierOf().typingTier, 'slow');
});

test('a text goes in at the first pace that fits the time, and never at a slower one than its own', () => {
  const own = resolveCadenceOptions(undefined, 'slow'), of = (characters: number, ms: number, from = own) => paceInTime(from, characters, ms);
  assert.equal(of(100, 60_000), undefined);
  const chosen = [60_000, 30_000, 8000, 3000, 100].map(ms => of(400, ms));
  assert.deepEqual(chosen, ['normal', 'fast', 'burst-paste', 'burst-paste', 'instant']);
  assert.equal(of(1_000_000, 60_000), 'instant');
  assert.equal(of(400, 5000, resolveCadenceOptions(undefined, 'fast')), 'burst-paste');
  assert.equal(of(400, 0), 'instant');
});
