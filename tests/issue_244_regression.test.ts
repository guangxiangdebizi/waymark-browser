import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { pageTurn } from '../src/browser/input/pageTurn.js';
import type { ClipboardCapability } from '../src/capabilities/ClipboardProvider.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';
import { tellOfPress } from '../src/browser/perception/evaluateResult.js';

// A field that selects its text when it is clicked, but only after one frame and one timer, so that input that follows
// the click at once is always too early. `seen` is what the field met, in order.
const LATER = {
  'timer, frame': 'done => setTimeout(() => requestAnimationFrame(done))',
  'frame, timer': 'done => requestAnimationFrame(() => setTimeout(done))'
};
const OLD = 'one line of text';
const field = (later: string) => `<title>Selects on click</title><body><textarea id="field" aria-label="field">${OLD}</textarea><script>{
    const el = document.getElementById('field'), later = ${later};
    window.seen = [];
    el.addEventListener('input', () => seen.push('input'));
    // As an editor does: the text goes where the selection is when the paste comes.
    el.addEventListener('paste', event => { event.preventDefault(); seen.push('input'); el.setRangeText(event.clipboardData.getData('text/plain')); });
    el.addEventListener('mouseup', () => later(() => { el.select(); seen.push('select'); }));
  }</script></body>`;
const names = Object.keys(LATER) as Array<keyof typeof LATER>;
const PAGES: Record<string, string> = Object.fromEntries(names.flatMap((name, at) => [
  [`/${at}`, field(LATER[name])],
  [`/framed-${at}`, `<title>Framed</title><body><iframe src="OTHER_SITE/${at}" width="500" height="200"></iframe></body>`]
]));
// A check box that shows its field one frame later, in the place of a banner.
PAGES['/reveals'] = `<title>Reveals</title><body><label><input type="checkbox" id="more" aria-label="more"> More</label><div id="banner" style="height:60px">Banner</div><input id="name" aria-label="name"><script>
  more.addEventListener('click', () => requestAnimationFrame(() => setTimeout(() => { banner.style.height = '200px'; })));
  document.getElementById('name').addEventListener('mousedown', event => event.target.setAttribute('data-hit', ''));</script></body>`;
PAGES['/plain'] = '<title>Plain</title><body><input aria-label="plain"></body>';

let h: PerceptionHarness;
before(async () => {
  // Without the pauses for show, and with the pointer of a page on this machine: the input follows as fast as it ever does.
  h = await perceptionHarness(PAGES, config => { config.capabilities.pacing = 'action.pacing.off'; config.browser.inputRules = [{ origin: '*', tier: 'local_fixture' }]; });
  // As in the test of #73: the text goes into headless Chrome's own clipboard, and the user's is left alone.
  const { page } = await h.open('/plain'), system = h.capabilities.get('action.clipboard.system') as unknown as ClipboardCapability;
  system.write = async text => {
    // A page copies only shortly after a press.
    await tellOfPress(page);
    await page.evaluate(value => {
      document.addEventListener('copy', event => { event.clipboardData!.setData('text/plain', value); event.preventDefault(); }, { once: true });
      document.execCommand('copy');
    }, text);
  };
});
after(async () => { await h.close(); });

const ACTS = {
  'paste, virtual clipboard': (ref: string) => ({ kind: 'paste', ref, value: 'new' }),
  'paste, system clipboard': (ref: string) => ({ kind: 'paste', ref, value: 'new' }),
  'fill': (ref: string) => ({ kind: 'fill', fields: [{ ref, value: 'new' }] }),
  // `type` adds to what is there, wherever the page has put the selection.
  'type': (ref: string) => ({ kind: 'type', ref, value: ' and new' })
} as const;

for (const [path, name] of names.flatMap((name, at) => [[`/${at}`, name], [`/framed-${at}`, `${name}, in a frame of another site`]])) {
  for (const [act, input] of Object.entries(ACTS)) test(`#244: ${act} comes after what the click set off (${name})`, async () => {
    h.runtime.setClipboardProvider(act.includes('system') ? 'action.clipboard.system' : 'action.clipboard.virtual');
    const { id, page } = await h.open(path);
    if (path.startsWith('/framed')) await page.frameLocator('iframe').locator('#field').waitFor();
    const { refs } = await h.runtime.snapshot(id), where = page.frames().at(-1)!;
    await h.runtime.act({ page: id, ...input(Object.values(refs).find(item => item.name === 'field')!.ref) } as Parameters<typeof h.runtime.act>[0]);
    assert.equal(await where.locator('#field').inputValue(), act === 'type' ? `${OLD} and new` : 'new');
    const seen = await where.evaluate(() => (window as unknown as { seen: string[] }).seen);
    assert.deepEqual([seen[0], new Set(seen.slice(1))], ['select', new Set(['input'])], `the page had selected before the text came: ${seen}`);
  });
}

test('#244: a paste by selector waits as well', async () => {
  const { id, page } = await h.open('/0');
  await h.runtime.act({ page: id, kind: 'paste', selector: '#field', value: 'new' });
  assert.equal(await page.locator('#field').inputValue(), 'new');
});

test('#244: the next field is looked for after the page has made room for it', async () => {
  const { id, page } = await h.open('/reveals');
  const { refs } = await h.runtime.snapshot(id), ref = (name: string) => Object.values(refs).find(item => item.name === name)!.ref;
  await h.runtime.act({ page: id, kind: 'fill', fields: [{ ref: ref('more'), value: 'true' }, { ref: ref('name'), value: 'Ada' }] });
  assert.equal(await page.locator('#name').inputValue(), 'Ada');
  assert.ok(await page.locator('#name[data-hit]').count(), 'the click met the field where it is now');
});

test('#244: a page that is busy, or gone, holds the action for no longer than the deadline', async () => {
  const { page } = await h.open('/plain');
  await page.evaluate(() => { setTimeout(() => { for (const end = Date.now() + 2500; Date.now() < end;); }, 20); });
  await new Promise(resolve => setTimeout(resolve, 60));
  const begun = performance.now();
  await pageTurn(page);
  const busy = performance.now() - begun;
  assert.ok(busy >= 390 && busy < 700, `${Math.round(busy)} ms`);
  await page.close();
  await pageTurn(page);
});
