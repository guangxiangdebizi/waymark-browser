import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// A key and a text go to whatever has the focus. A page that keeps the focus somewhere else, or an element that takes none,
// must not make them land in a field that nobody named.
const PAGES: Record<string, string> = {
  '/keys': `<title>-</title><body><form onsubmit="event.preventDefault(); document.title = 'submitted'"><input id="q" aria-label="Search" value="old words"><button>Go</button></form>
    <div id="card" style="cursor:pointer;padding:20px" onclick="document.title = 'opened'">Open the card</div><div id="list" tabindex="0" onkeydown="document.title = 'list ' + event.key"><p>First entry</p></div></body>`,
  '/locked': `<title>-</title><body><input id="a" aria-label="First" value="keep"><input id="b" aria-label="Second" readonly value="2026-01-01"><input id="c" aria-label="Third" disabled value="no"><script>
    document.addEventListener('mousedown', event => { if (event.target.id !== 'a') setTimeout(() => a.focus()); }); a.focus();</script></body>`,
  '/masked-field': `<title>-</title><body style="margin:0"><input id="a" aria-label="Name"><input id="b" aria-label="Other" autofocus value="keep"><div style="position:fixed;inset:0">Please wait</div></body>`
};
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; }); });
after(async () => { await h.close(); });

async function open(path: string) {
  const { id, page } = await h.open(path);
  return { page, act: (input: Record<string, unknown>) => h.runtime.act({ page: id, ...input } as never), ref: async (pattern: RegExp) => refOf((await h.runtime.snapshot(id)).text, pattern) };
}

test('a key goes to the element named or nowhere', { timeout: 90_000 }, async () => {
  const { page, act, ref } = await open('/keys');
  const state = () => page.evaluate('[document.title, q.value]');
  for (const target of [{ ref: await ref(/"Open the card"/) }, { text: 'Open the card' }]) {
    await act({ kind: 'click', selector: '#q' });
    await assert.rejects(act({ kind: 'press', key: 'Enter', ...target }), (error: { code?: string; message?: string }) => error.code === 'USAGE' && /takes no focus.*Click it instead/.test(error.message ?? ''));
    await act({ kind: 'click', selector: '#q' });
    await act({ kind: 'press', key: 'Backspace', ...target });
    assert.deepEqual(await state(), ['-', 'old words'], 'the field that had the focus got neither');
  }
  await act({ kind: 'press', key: 'ArrowDown', text: 'First entry' });
  assert.deepEqual(await state(), ['list ArrowDown', 'old words'], 'what the text stands in takes the focus, and its keys');
  await act({ kind: 'press', key: 'End', selector: '#q' });
  await act({ kind: 'press', key: 'Backspace', selector: '#q' });
  assert.deepEqual(await state(), ['list ArrowDown', 'old word']);
});

test('a text goes into the field named or nowhere', { timeout: 120_000 }, async () => {
  const values = '[...document.querySelectorAll("input")].map(field => field.value)';
  for (const [id, why] of [['b', /read-only/], ['c', /switched off/]] as const) for (const kind of ['fill', 'type', 'paste']) for (const by of ['ref', 'selector']) {
    const { page, act, ref } = await open('/locked');
    const target = by === 'ref' ? await ref(id === 'b' ? /"Second"/ : /"Third"/) : undefined;
    await assert.rejects(act(target && kind === 'fill' ? { kind, fields: [{ ref: target, value: 'XYZ' }] } : { kind, value: 'XYZ', ...(target ? { ref: target } : { selector: `#${id}` }) }), why, `${kind} ${id} by ${by}`);
    assert.deepEqual(await page.evaluate(values), ['keep', '2026-01-01', 'no']);
  }
  for (const kind of ['fill', 'type', 'paste']) {
    const { page, act } = await open('/masked-field');
    await assert.rejects(act({ kind, selector: '#a', value: 'XYZ' }), { code: 'TARGET_DRIFT' });
    assert.deepEqual(await page.evaluate(values), ['', 'keep']);
  }
});
