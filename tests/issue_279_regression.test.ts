import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { perceptionHarness, refLines, refOf, type PerceptionHarness } from './fixtures/perception.js';

const REASONS = '<option>Choose</option><option>Broken</option><option>Too small</option>';
/** Label and control as sites write them, what the control is called, and what Chrome calls it where that differs. */
const FORMS: Array<[id: string, html: string, name: string, chrome?: string]> = [
  ['around', `<label>Reason<br><select id="around">${REASONS}</select></label>`, 'Reason'],
  ['beside', `<label for="beside">Reason beside</label> <select id="beside">${REASONS}</select>`, 'Reason beside'],
  ['chinese', '<label><span>退款原因</span><select id="chinese"><option>选择原因</option><option>质量问题</option></select></label>', '退款原因'],
  ['both-sides', '<label>Sort by <select id="both-sides"><option>price</option><option>date</option></select> first</label>', 'Sort by first'],
  ['area', '<label>Your words <textarea id="area">What is there already</textarea></label>', 'Your words'],
  ['line', '<label>Email <input id="line" value="a@example.com"></label>', 'Email'],
  ['box', '<label><input type="checkbox" id="box"> I agree</label>', 'I agree'],
  ['radio', '<label><input type="radio" id="radio"> By post <small>(3 days)</small></label>', 'By post (3 days)'],
  ['with-choice', '<label><input type="checkbox" id="with-choice"> Remind me every <select><option>day</option><option selected>week</option></select></label>', 'Remind me every week'],
  ['hidden-part', `<label>City <span hidden>not shown</span><select id="hidden-part"><option>Rome</option></select></label>`, 'City'],
  ['button', '<label>Colour <button type="button" id="button">Pick one</button></label>', 'Colour'],
  ['link', '<label><input type="checkbox"> I accept the <a href="#terms" id="link">terms</a></label>', 'terms'],
  ['pointed', `<div id="group">Size <select id="pointed" aria-labelledby="group"><option>S</option><option>M</option></select></div>`, 'Size'],
  ['editor', '<label>Story <span id="editor" role="textbox" contenteditable>Once upon a time</span></label>', 'Story', ''], // no label counts for an editor in HTML; people read it all the same
];
const PAGES = {
  '/labels': `<body>${FORMS.map(([, html]) => `<p>${html}</p>`).join('')}</body>`,
  '/typed': '<body><label><input type="checkbox" id="box"> Pay <input id="sum" value="4711"> at once</label></body>'
};

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES, config => { config.browser.inputRules = undefined; }); });
after(async () => { await h.close(); });

/** What Chrome's own accessibility tree calls each element with an id. */
async function chromeNames(page: Page): Promise<Record<string, string>> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Accessibility.enable');
    const names: Record<string, string> = {};
    for (const [id] of FORMS) {
      const { result } = await cdp.send('Runtime.evaluate', { expression: `document.getElementById(${JSON.stringify(id)})` });
      const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { objectId: result.objectId, fetchRelatives: false });
      names[id] = String(nodes[0].name?.value ?? '').replace(/\s+/g, ' ').trim();
    }
    return names;
  } finally { await cdp.detach(); }
}

test('#279: a control in its label is called what Chrome calls it, and found by that name', async () => {
  const { id, page } = await h.open('/labels'), { text } = await h.runtime.snapshot(id);
  assert.deepEqual(await chromeNames(page), Object.fromEntries(FORMS.map(([field, , name, chrome = name]) => [field, chrome])), 'Chrome');
  const refs = Object.fromEntries(await Promise.all(FORMS.map(async ([field, , name]) => [field, refLines(text).filter(line => line.includes(` ${JSON.stringify(name)}`)).length])));
  assert.deepEqual(refs, Object.fromEntries(FORMS.map(([field]) => [field, 1])), text);
  assert.equal(text.match(/Too small/g)?.length, 2, 'the options of the two lists, once each');
  for (const [field, name] of [['around', 'Reason'], ['beside', 'Reason beside']]) {
    const done = await h.runtime.act({ page: id, kind: 'select', find: { role: 'combobox', name, exact: true }, value: 'Broken' } as never) as any;
    assert.equal(done.outcome, 'verified');
    assert.equal(await page.evaluate(`document.getElementById(${JSON.stringify(field)}).value`), 'Broken');
  }
  assert.equal((await h.runtime.act({ page: id, kind: 'fill', find: { role: 'combobox', name: '退款原因', exact: true }, value: '质量问题' } as never) as any).outcome, 'verified');
  assert.equal((await h.runtime.act({ page: id, kind: 'fill', find: { name: 'Story', exact: true }, value: 'New' } as never) as any).outcome, 'verified');
  // Whatever was chosen or typed, the names stay.
  const again = (await h.runtime.snapshot(id)).text;
  for (const name of ['Reason', '退款原因', 'Your words', 'Story']) refOf(again, new RegExp(` ${JSON.stringify(name)}`));
  await h.runtime.tabs('close', id);
});

test('#279: what is typed into another field of a label is no part of a name', async () => {
  const { id } = await h.open('/typed'), { text } = await h.runtime.snapshot(id);
  refOf(text, /checkbox "Pay at once" unchecked/);
  assert.equal(text.match(/4711/g)?.length, 1, text);
  await h.runtime.tabs('close', id);
});
