import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test, { after, before } from 'node:test';
import { runBatch, type BatchRuntimePort } from '../src/browser/Batch.js';
import { judgeField } from '../src/browser/outcome/fieldCheck.js';
import { concludeOutcome, unknownOnceSent } from '../src/browser/outcome/outcomeLog.js';
import { DispatchLog } from '../src/browser/session/dispatchLog.js';
import { WaymarkError } from '../src/errors.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// #183: `ok: true` says the input was sent. These pages do what sites do to it afterwards.
const SECRET = 'zq-Secret-7731';
const FORM = `<title>Form</title><body>
<input id="plain" aria-label="Plain"><input id="cut" aria-label="Cut" maxlength="5"><input id="phone" aria-label="Phone"><input id="late" aria-label="Late">
<input id="reset" aria-label="Reset"><input id="refuse" aria-label="Refuse"><input id="react" aria-label="Controlled"><input id="pin" type="password" aria-label="Pin">
<input id="pin2" type="password" aria-label="Pin cut" maxlength="4"><div id="rich" contenteditable role="textbox" aria-label="Rich" style="min-height:30px;border:1px solid"></div>
<textarea id="chat" aria-label="Chat"></textarea><input id="day" type="date" aria-label="Day"><input id="box" type="checkbox" aria-label="Agree"><input id="stuck" type="checkbox" aria-label="Stuck">
<select id="city" aria-label="City"><option>Beijing</option><option>Shanghai</option></select><select id="pinned" aria-label="Pinned"><option>One</option><option>Two</option></select>
<button id="save">Save</button><button id="dead">Dead</button><p id="out">nothing saved</p><script>
const $ = id => document.getElementById(id);
$('phone').oninput = e => { const d = e.target.value.replace(/\\D/g, ''); e.target.value = d.replace(/^(\\d{3})(\\d{1,4})?(\\d{1,4})?.*/, (_, a, b, c) => [a, b, c].filter(Boolean).join(' ')); };
let kept = ''; $('late').onbeforeinput = e => { e.preventDefault(); kept += e.data || ''; clearTimeout(window.lt); window.lt = setTimeout(() => { $('late').value = kept; }, 250); };
$('reset').oninput = e => { clearTimeout(window.rt); window.rt = setTimeout(() => { e.target.value = ''; }, 90); };
$('refuse').onbeforeinput = e => e.preventDefault();
let state = ''; $('react').oninput = e => { state = e.target.value.toUpperCase().slice(0, 6); e.target.value = state; };
$('chat').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); e.target.value = ''; } };
$('stuck').onclick = e => e.preventDefault();
$('pinned').onchange = e => { e.target.selectedIndex = 0; };
$('save').onclick = () => { $('out').textContent = 'saved record 7'; };
</script></body>`;

interface Acted { ok: boolean; outcome: string; outcomeNote?: string; evidence?: { checked: number; verified: number; problems?: Array<Record<string, unknown>>; reformatted?: Array<Record<string, unknown>> } }
let h: PerceptionHarness, server: Server, posts = 0;
before(async () => {
  // No simulated slips: some of these fields do not take one back.
  h = await perceptionHarness({ '/form': FORM }, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; });
  server = createServer((req, res) => {
    if (req.method === 'POST') { posts++; req.socket.destroy(); return; }
    // Clicks are counted and not requests: Chromium itself may send a POST again whose connection was cut.
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Pay</title><button onclick="window.clicks = (window.clicks || 0) + 1; fetch(\'/pay\', { method: \'POST\' }).catch(() => {})">Pay</button>');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
});
after(async () => { await h.close(); server.closeAllConnections(); server.close(); });

async function form() {
  const { id, page } = await h.open('/form');
  const text = (await h.runtime.snapshot(id)).text;
  const ref = (name: string) => refOf(text, new RegExp(`"${name}"`));
  const act = (input: Record<string, unknown>) => h.runtime.act({ page: id, ...input } as never) as unknown as Promise<Acted>;
  return { id, page, ref, act, fill: (name: string, value: string) => act({ kind: 'fill', fields: [{ ref: ref(name), value }] }) };
}

test('#183: a field that holds the text is verified, one that does not is never called so', { timeout: 120_000 }, async () => {
  const { fill } = await form();
  const got: Record<string, string> = {};
  for (const [name, value] of [['Plain', 'hello 你好'], ['Cut', '1234567'], ['Phone', '12025550100'], ['Late', 'abc'], ['Reset', 'gone'], ['Refuse', 'no'], ['Controlled', 'abcdefgh'], ['Rich', 'two words'], ['Day', '2026-12-23']]) {
    const result = await fill(name, value);
    assert.equal(result.ok, true, 'ok keeps its meaning for clients that read only that');
    got[name] = [result.outcome, ...(result.evidence?.problems ?? []).map(item => String(item.reason))].join(' ');
  }
  assert.deepEqual(got, {
    Plain: 'verified', Cut: 'failed cut', Phone: 'observed', Late: 'verified', Reset: 'failed empty', Refuse: 'failed empty',
    Controlled: 'failed different', Rich: 'verified', Day: 'verified'
  });
});

test('#183: check boxes and lists are read back', { timeout: 60_000 }, async () => {
  const { fill, act, ref } = await form();
  assert.equal((await fill('Agree', 'true')).outcome, 'verified');
  assert.equal((await fill('Stuck', 'true')).outcome, 'failed');
  assert.equal((await act({ kind: 'select', ref: ref('City'), value: 'Shanghai' })).outcome, 'verified');
  const pinned = await act({ kind: 'select', ref: ref('Pinned'), value: 'Two' });
  assert.deepEqual([pinned.outcome, pinned.evidence?.problems?.[0]?.actual], ['failed', 'One']);
});

test('#183: by selector the same checks hold, and added text is told from text that was there', { timeout: 60_000 }, async () => {
  const { act, page } = await form();
  assert.equal((await act({ kind: 'fill', selector: '#plain', value: 'abc' })).outcome, 'verified');
  assert.equal((await act({ kind: 'fill', selector: '#cut', value: '1234567' })).outcome, 'failed');
  assert.equal((await act({ kind: 'fill', selector: '#box', value: 'true' })).outcome, 'verified');
  assert.equal((await act({ kind: 'type', selector: '#plain', value: 'def' })).outcome, 'verified');
  assert.equal(await page.evaluate('document.getElementById("plain").value'), 'abcdef');
  await page.evaluate('document.getElementById("refuse").value = "no"');
  assert.equal((await act({ kind: 'type', selector: '#refuse', value: 'no' })).outcome, 'failed', 'the old text is no proof of the new');
});

test('#183: a password is compared in the page and never told', { timeout: 60_000 }, async () => {
  const { fill } = await form();
  const good = await fill('Pin', SECRET), bad = await fill('Pin cut', SECRET);
  assert.deepEqual([good.outcome, bad.outcome], ['verified', 'failed']);
  assert.deepEqual(bad.evidence?.problems, [{ field: 0, check: 'text', reason: 'different', expected: `${SECRET.length} characters`, actual: '4 characters' }]);
  const told = JSON.stringify([good, bad]);
  assert.ok(!told.includes(SECRET) && !told.includes(SECRET.slice(0, 4)), 'neither the password nor its beginning is in a result');
});

test('#183: the check a caller names decides, and a click nobody saw is only sent', { timeout: 60_000 }, async () => {
  const { act, ref } = await form();
  assert.equal((await act({ kind: 'click', ref: ref('Dead') })).outcome, 'sent');
  assert.equal((await act({ kind: 'click', ref: ref('Save') })).outcome, 'observed');
  assert.equal((await act({ kind: 'click', ref: ref('Save'), expect: { text: 'saved record 7' } })).outcome, 'verified');
  const wrong = await act({ kind: 'click', ref: ref('Save'), expect: { text: 'saved record 8', timeoutMs: 200 } });
  assert.deepEqual([wrong.ok, wrong.outcome, Boolean(wrong.outcomeNote)], [true, 'failed', true], 'it was saved, but not the record that was meant');
  assert.notEqual((await act({ kind: 'type', ref: ref('Chat'), value: 'sent with return\n' })).outcome, 'failed', 'a box that empties when it sends has not refused its text');
});

test('#183: nothing is sent twice when the answer to a submission is lost', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/form');
  await h.runtime.navigateAction(id, 'url', `http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  const result = await h.runtime.act({ page: id, kind: 'click', selector: 'button' } as never) as unknown as Acted;
  assert.notEqual(result.outcome, 'verified');
  const page = await h.runtime.getPage(id);
  assert.equal(await page.evaluate('window.clicks'), 1);
  assert.ok(posts >= 1);
  const sent = new DispatchLog(), none = new DispatchLog();
  sent.started = true;
  const lost = () => new WaymarkError('CONNECTION_LOST', 'lost');
  assert.equal((unknownOnceSent(lost(), sent) as WaymarkError).data.outcome, 'unknown');
  assert.equal((unknownOnceSent(lost(), none) as WaymarkError).data.outcome, undefined, 'nothing had been sent, so nothing can have happened');
});

test('#183: a batch does not go on with a value the page does not hold', async () => {
  const done: string[] = [];
  const runtime = {
    audit: { record: () => ({ id: 'x' }) }, isPaused: () => false, resolvePage: async () => ({ id: 1 }), batchPauses: () => async () => 0,
    act: async (step: { kind: string }) => { done.push(step.kind); return { ok: true, page: 1, ...(step.kind === 'fill' ? { outcome: 'failed', evidence: { problems: [{ field: 0 }] } } : { outcome: 'observed' }) }; }
  } as unknown as BatchRuntimePort;
  const steps = [{ kind: 'fill', selector: '#a', value: 'x' }, { kind: 'click', selector: '#pay' }] as never;
  const stopped = await runBatch(runtime, { page: 1, steps });
  assert.deepEqual([stopped.ok, stopped.stoppedAt, stopped.steps[0].outcome, done], [false, 0, 'failed', ['fill']]);
  await runBatch(runtime, { page: 1, steps, stopOnFailure: false });
  assert.deepEqual(done, ['fill', 'fill', 'click'], 'the caller can ask to go on');
});

test('#183: what counts as the same value in another format', () => {
  const verdict = (want: string, value: string) => judgeField({ check: 'text', want }, { value }).verdict;
  for (const [want, value] of [['12025550100', '120 2555 0100'], ['7700900100', '+44 7700-900-100'], ['2026-12-23', '12/23/2026'], ['1234.5', '1,234.50'], ['1234.5', '1.234,50 €'], ['1234,50', '1,234.50'], ['0,5', '0.5'], ['100', '¥100.00'], ['ab-12', 'AB12']]) assert.equal(verdict(want, value), 'reformatted', `${want} -> ${value}`);
  for (const [want, value] of [['-5', '5'], ['1.50', '150'], ['12,5', '125'], ['0,5', '05'], ['2026-12-23', '2026-12-24'], ['12025550100', '12025550101'], ['0123', '123'], ['abc', 'abcd'], ['你好', '你']]) assert.equal(verdict(want, value), 'failed', `${want} -> ${value}`);
  assert.equal(concludeOutcome([], { changed: false }).outcome, 'sent');
});
