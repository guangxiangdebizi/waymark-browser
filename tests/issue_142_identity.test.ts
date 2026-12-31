import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadOrCreatePersona, savePersona } from '../src/browser/persona/PersonaCatalog.js';
import { connectCdp } from '../src/browser/engine/handover/cdpWire.js';
import type { BrowserRecord } from '../src/core/state/handoverRecord.js';
import { inTransit, restless, type Look } from './fixtures/handover/restless.js';
import { browsersOf, noChromium, side, sleep, slow, until } from './fixtures/handover/rig.js';
import { removeDir } from './fixtures/removeDir.js';

// Every browser looks every 15 ms.
const live = { skip: noChromium, timeout: 120_000, concurrency: slow ? 1 : 3 };
/** Requests a page sent before it stood still reach the site a little later. The looks carry the time of the script. */
const ON_THE_WAY_MS = 150;

async function through(t: test.TestContext, step: 'moving' | 'unpaused', meanwhile?: (record: BrowserRecord) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'wm-identity-')), site = await restless(t, { wayBack: Boolean(meanwhile) });
  if (step === 'unpaused') {
    // An account as 0.43.0 made it. The browser of a newer one has the place by itself, with nobody there (#513).
    const { toldAtStart: _new, ...persona } = loadOrCreatePersona('default', root, { region: 'JP' });
    savePersona(persona, root);
  }
  t.after(async () => { for (const pid of browsersOf(root)) process.kill(pid, 'SIGKILL'); await sleep(200); removeDir(root); });
  await side('leave', root, 'on', step, '30', site.url);
  const left = Date.now();
  assert.equal(browsersOf(root).length, 1, 'the browser is open with nobody at it');
  await meanwhile?.(JSON.parse(readFileSync(join(root, 'engine-chromium/waymark-browser-handover.json'), 'utf8')));
  await sleep(slow ? 2500 : 1000);
  const alone = { looks: site.looks.filter(({ at }) => at > left), requests: site.requests.filter(({ at }) => at > left + ON_THE_WAY_MS) };
  if (step === 'unpaused') return { ...site, left, alone, lines: [] as string[] };
  const { lines } = await side('take', root, 'on', step);
  await until('the browser has ended', () => !browsersOf(root).length);
  // A browser that is told to close lets go of its DevTools clients before its pages.
  const closing = Number(lines.find(line => line.startsWith('closing '))?.slice(8) ?? Infinity);
  return { ...site, looks: site.looks.filter(({ at }) => at <= closing), left, alone, lines };
}

test('#142 (c): a site that never stands still sees the persona and never the machine across a handover', live, async t => {
  await Promise.all([1, 2, 3].map(round => t.test(`round ${round}`, async t => {
    const { looks, requests, moves, left, alone, lines } = await through(t, 'moving');
    assert.equal(JSON.parse(lines[0]).result, 'handed_over', lines[0]);
    const persona = looks.find(({ who }) => who === 'page')!;
    assert.deepEqual([persona.seen.zone, persona.seen.locale, persona.seen.languages], ['Asia/Tokyo', 'ja', 'ja-JP,ja,en-US,en'], 'not this machine\'s');
    // While nobody is there, nothing runs and nothing is asked for.
    assert.deepEqual(alone, { looks: [], requests: [] });
    // From the first statement afterwards every script and every request says what it said before, until the page moves on.
    // (After a move Chrome itself shows an old document, and one whose process another tab leaves, the machine for a moment. That is so in ordinary running too.)
    const after = looks.filter(({ at }) => at > left), moved = Math.min(...moves.filter(at => at > left));
    for (const who of ['page', 'frame', 'worker']) assert.ok(after.filter(look => look.who === who).length > 20, `the ${who} goes on`);
    const same = ({ seen, header, screen }: Look) => JSON.stringify([seen, header, screen ?? persona.screen]) === JSON.stringify([persona.seen, persona.header, persona.screen]);
    if (!inTransit({ looks, moves }, after[0].at)) assert.deepEqual(after.filter(look => look.at <= moved && !same(look)), []);
    const documents = requests.filter(({ at }) => at > left).filter(({ path }) => path === '/' || path === '/frame' || path === '/worker.js');
    assert.ok(documents.length > 8);
    assert.deepEqual([...new Set(documents.map(({ header }) => JSON.stringify(header)))], [JSON.stringify(persona.header)]);
  })));
});

test('#142 (c): Back in the browser\'s own window, while nobody is there, brings an old page out of the cache under the persona', live, async t => {
  const { looks, moves, left, alone, lines } = await through(t, 'moving', async ({ port }) => {
    const person = await connectCdp(port), first = await person.send('Target.getTargets') as { targetInfos: Array<{ type: string; url: string; targetId: string }> };
    const left = first.targetInfos.find(({ type, url }) => type === 'page' && url.startsWith('http'))!;
    const { sessionId } = await person.send('Target.attachToTarget', { targetId: left.targetId, flatten: true }) as { sessionId: string };
    const { currentIndex, entries } = await person.send('Page.getNavigationHistory', {}, sessionId) as { currentIndex: number; entries: Array<{ id: number }> };
    await person.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id }, sessionId);
    // The browser itself says which page is there, also when the page was stopped before it could say anything.
    const address = async () => (await person.send('Target.getTargets') as typeof first).targetInfos.find(({ type, url }) => type === 'page' && url.startsWith('http'))?.url;
    await until('the page is back', async () => ![undefined, left.url].includes(await address()), 5000);
    await person.close();
  });
  const persona = looks.find(({ who }) => who === 'page')!;
  // Chrome connects a page out of the cache to its DevTools clients a moment after it runs again, in ordinary running too.
  // On a public runner that moment was 170 ms.
  const settled = (alone.looks[0]?.at ?? left) + (slow ? 500 : 100), moved = Math.min(...moves.filter(at => at > left));
  assert.deepEqual(alone.looks.filter(({ at }) => at > settled), [], 'and stands still like the others');
  assert.deepEqual(looks.filter(({ at, seen, header }) => at > settled && at <= moved && JSON.stringify([seen, header]) !== JSON.stringify([persona.seen, persona.header])), []);
  assert.equal(JSON.parse(lines[0]).result, 'handed_over', lines[0]);
});

test('#142 (c): the same site does see the machine when its pages are left running, so the check above can fail', live, async t => {
  const { alone } = await through(t, 'unpaused');
  assert.ok(alone.looks.some(({ seen }) => seen.zone !== 'Asia/Tokyo'));
  // The languages of its requests come from the start of the browser and hold without anybody (#144).
  assert.ok(alone.requests.every(({ header }) => String(header.languages).startsWith('ja-JP')));
});
