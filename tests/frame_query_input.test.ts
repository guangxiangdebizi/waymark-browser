import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// A field named by selector or text and `frame` is worked on in the frame's own document, where a point counts from the
// frame's corner. The page around it has nothing at that point, or another field.
const FORM = `<title>Form</title><body style="margin:0">
  <input id="name" aria-label="Name" value="old name" style="position:absolute;left:20px;top:20px;width:200px">
  <div id="note" role="textbox" aria-label="Note" contenteditable="true" style="position:absolute;left:20px;top:70px;width:260px;min-height:40px">old note</div>
  <button id="go" style="position:absolute;left:20px;top:150px" onclick="this.textContent = 'gone'">Go</button></body>`;
const around = (site: string) => `<title>Around</title><body style="margin:0"><textarea id="outer" aria-label="Outer" style="position:absolute;left:0;top:0;width:500px;height:120px">outer</textarea>
  <iframe src="${site}/form" style="position:absolute;left:120px;top:160px;width:400px;height:260px;border:0"></iframe></body>`;

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/form': FORM, '/same': around(''), '/other': around('OTHER_SITE') }, config => { config.capabilities.pacing = 'action.pacing.off'; }); });
after(async () => { await h.close(); });

for (const path of ['/same', '/other']) {
  test(`fill, type and press reach a field named by selector in a frame (${path})`, async () => {
    const { id, page } = await h.open(path);
    await page.waitForFunction(() => document.querySelector('iframe') !== null);
    const frame = page.frames()[1];
    await frame.waitForSelector('#go');
    const field = { page: id, frame: 1, selector: '#name' }, note = { page: id, frame: 1, selector: '#note' };
    await h.runtime.act({ ...field, kind: 'fill', value: 'new name' });
    assert.equal(await frame.locator('#name').inputValue(), 'new name');
    await h.runtime.act({ ...field, kind: 'type', value: ' and more' });
    assert.equal(await frame.locator('#name').inputValue(), 'new name and more');
    await h.runtime.act({ ...note, kind: 'fill', value: 'one\ntwo' });
    assert.deepEqual((await frame.locator('#note').innerText()).split(/\n+/).filter(Boolean), ['one', 'two']);
    await h.runtime.act({ ...field, kind: 'press', key: 'Backspace' });
    assert.equal(await frame.locator('#name').inputValue(), 'new name and mor');
    await h.runtime.act({ page: id, frame: 1, selector: '#go', kind: 'press', key: 'Enter' });
    assert.equal(await frame.locator('#go').innerText(), 'gone');
    assert.equal(await page.locator('#outer').inputValue(), 'outer', 'the page around the frame is left alone');
  });
}

test('a key for a target named by selector goes there, also when an editor has the focus or the target has parts', async () => {
  const { id, page } = await h.open('/form');
  await page.locator('#note').click();
  await h.runtime.act({ page: id, selector: '#name', kind: 'press', key: 'Backspace' });
  assert.equal(await page.locator('#name').inputValue(), 'old nam');
  assert.equal(await page.locator('#note').innerText(), 'old note');
  await page.locator('#go').evaluate(el => { el.innerHTML = '<b style="display:block;padding:4px">Go</b>'; });
  await h.runtime.act({ page: id, selector: '#go', kind: 'press', key: 'Enter' });
  assert.equal(await page.locator('#go').innerText(), 'gone');
});
