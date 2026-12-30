import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// "I have read [the policy] and [the terms]": the middle of such a label is a link. A press meant for the box lands on the
// box, or on a part of its label that is nothing else, however the box is drawn. A link says in the title that it was hit.
const hit = `document.title = 'link'`;
const LINKS = `<a href="/policy" target="_blank" onclick="${hit}">the privacy policy</a> and <a href="/terms" target="_blank" onclick="${hit}">the terms of use</a>`;
const SEE_THROUGH = 'position:absolute;opacity:0;width:16px;height:16px;margin:0';
const BOX = '<span class="box"></span>';
const page = (body: string, script = '') => `<title>-</title><style>body{font:16px sans-serif} .box{display:inline-block;width:14px;height:14px;border:1px solid} .away{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)}
  .drawn::before{content:"";display:inline-block;width:14px;height:14px;border:1px solid} a,.link{color:blue} .link,.hand{cursor:pointer}</style><body><p>Create an account</p><div style="width:420px">${body}</div>${script}</body>`;
const turns = `onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') !== 'true')"`;
const byScript = `<script>for (const el of document.querySelectorAll('.link')) el.addEventListener('click', event => { event.preventDefault(); ${hit}; });</script>`;
const PAGES: Record<string, string> = {
  '/native': page(`<label><input type="checkbox"> I have read ${LINKS}</label>`),
  '/see-through': page(`<label><span><input type="checkbox" style="${SEE_THROUGH}">${BOX}</span><span> I have read ${LINKS}</span></label>`),
  '/not-rendered': page(`<label><input type="checkbox" style="display:none">${BOX} I have read ${LINKS}</label>`),
  '/clipped': page(`<input type="checkbox" class="away" id="c"><label for="c" class="drawn"> I have read ${LINKS}</label>`),
  '/links-only': page(`<label><input type="checkbox" class="away">${BOX}${LINKS}</label>`),
  '/radio': page(`<label><input type="radio" style="display:none">${BOX} I have read ${LINKS}</label>`),
  '/role': page(`<div role="checkbox" aria-checked="false" tabindex="0" ${turns}>${BOX} I have read ${LINKS}</div>`),
  '/switch': page(`<div role="switch" aria-checked="false" tabindex="0" ${turns}>I have read ${LINKS}</div>`),
  // A link that only a script makes one: nothing in the page says so.
  '/scripted': page(`<label class="hand"><input type="checkbox" style="display:none">${BOX}<span> I agree to <span class="link">the long privacy policy of this service and of its partners</span></span></label>`, byScript),
  '/scripted-drawn': page(`<label><input type="checkbox" class="away"><span class="drawn"> I agree to <span class="link">the long privacy policy of this service and of its partners</span></span></label>`, byScript),
  '/button-in-it': page(`<label><input type="checkbox" style="display:none">${BOX} Send news <button type="button" onclick="${hit}" style="width:240px">What is that?</button></label>`),
  '/wrapped': page(`<label style="display:block;width:150px"><input type="checkbox" style="display:none">Yes: <a href="/policy" target="_blank" onclick="${hit}">the whole of the privacy policy, the terms of use and the rules of the house</a> .</label>`),
  '/plain': page(`<label><input type="checkbox" style="display:none">${BOX}<span> Keep me signed in on this computer</span></label>`)
};
/** The label is nothing but a link, and the box shows nowhere. */
const NOWHERE = page(`<input type="checkbox" class="away" id="n"><label for="n"><a href="/policy" target="_blank" onclick="${hit}">Everything about the privacy policy</a></label>`);
const FIELD = page(`<label for="mail">Mail <a href="/policy" target="_blank" onclick="${hit}">what we do with it and why we ask</a></label><p><input id="mail"></p>`);

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ ...PAGES, '/nowhere': NOWHERE, '/field': FIELD, '/policy': '<title>Policy</title>', '/terms': '<title>Terms</title>' }); });
after(async () => { await h.close(); });

async function open(path: string) {
  const { id, page } = await h.open(path), tabs = page.context().pages().length;
  const act = (input: Record<string, unknown>) => h.runtime.act({ page: id, ...input } as never) as unknown as Promise<{ outcome: string }>;
  const ref = async () => refOf((await h.runtime.snapshot(id)).text, /\] (checkbox|radio|switch) /);
  const state = async () => ({ ticked: await page.evaluate(`(() => { const box = document.querySelector('input,[role]'); return 'checked' in box ? box.checked : box.getAttribute('aria-checked') === 'true'; })()`), title: await page.title(), opened: page.context().pages().length - tabs });
  const again = () => page.evaluate(`(() => { document.title = '-'; const box = document.querySelector('input,[role]'); if ('checked' in box) box.checked = false; else box.setAttribute('aria-checked', 'false'); })()`);
  return { id, page, act, ref, state, again };
}
const TICKED = { ticked: true, title: '-', opened: 0 };

for (const path of Object.keys(PAGES)) test(`a press for the box lands on the box: ${path.slice(1)}`, { timeout: 90_000 }, async () => {
  const w = await open(path), ref = await w.ref();
  assert.equal((await w.act({ kind: 'fill', fields: [{ ref, value: 'true' }] })).outcome, 'verified');
  assert.deepEqual(await w.state(), TICKED, 'fill by ref');
  await w.again();
  await w.act({ kind: 'click', ref });
  assert.deepEqual(await w.state(), TICKED, 'click by ref');
  await w.again();
  const selector = path === '/role' || path === '/switch' ? '[role]' : 'label';
  await w.act({ kind: 'click', selector });
  assert.deepEqual(await w.state(), TICKED, 'click by selector');
  await w.again();
  assert.equal((await w.act({ kind: 'fill', selector, value: 'true' })).outcome, 'verified');
  assert.deepEqual(await w.state(), TICKED, 'fill by selector');
});

test('a link in the label is still pressed when it is meant, and a point that is given counts', { timeout: 90_000 }, async () => {
  const w = await open('/not-rendered');
  await w.act({ kind: 'click', text: 'the privacy policy' });
  assert.deepEqual(await w.state(), { ticked: false, title: 'link', opened: 1 });
});

test('a box that can be pressed nowhere is not pressed, and the reply says what lies there', { timeout: 90_000 }, async () => {
  const w = await open('/nowhere'), ref = await w.ref();
  await assert.rejects(w.act({ kind: 'click', ref }), { code: 'TARGET_DRIFT' });
  assert.deepEqual(await w.state(), { ticked: false, title: '-', opened: 0 });
});

test('the label of a text field gives it the focus and opens no link', { timeout: 90_000 }, async () => {
  const w = await open('/field');
  await w.act({ kind: 'click', selector: 'label' });
  assert.deepEqual([await w.page.title(), await w.page.evaluate('document.activeElement.id')], ['-', 'mail']);
});
