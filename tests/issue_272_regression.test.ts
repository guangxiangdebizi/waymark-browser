import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

const PAGE = `<body><form>
  <input type="radio" name="see" value="everyone"><input type="radio" name="see" value="friends" checked><input type="radio" name="see" value="me">
  <input type="checkbox" name="tell" value="followers" checked><input type="checkbox" name="late" value="tomorrow"><input type="checkbox" name="plain">
  <input name="title" value="Bread at night"><select name="area"><option value="f">Food</option><option value="t" selected>Travel</option></select>
  <textarea name="words">Crust and crumb</textarea><input type="password" name="word" value="s3cret">
</form><script>document.querySelector('[name=tell]').click(); document.querySelector('[name=late]').click();</script></body>`;
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/form': PAGE }); });
after(async () => { await h.close(); });

test('#272: the value of a radio button or a box is one question, its state another', async () => {
  const { id } = await h.open('/form');
  const { items: [{ values, missing }] } = await h.runtime.extract(id, { fields: {
    chosen: '[name=see]:checked@value', isChosen: '[name=see]:checked', first: '[name=see]', ways: { selector: '[name=see]', attr: 'value', all: true },
    // The markup says what was ticked at first; the page has changed that since.
    tell: '[name=tell]', tellState: '[name=tell]@checked', tellValue: '[name=tell]@value', late: '[name=late]@checked', plain: '[name=plain]@value',
    title: '[name=title]@value', titleToo: '[name=title]', area: '[name=area]@value', words: '[name=words]@value', word: { selector: '[name=word]', attr: 'value', optional: true }
  } } as never) as { items: Array<{ values: Record<string, unknown>; missing?: Record<string, string> }> };
  assert.deepEqual(values, {
    chosen: 'friends', isChosen: true, first: false, ways: ['everyone', 'friends', 'me'],
    tell: false, tellState: false, tellValue: 'followers', late: true, plain: 'on',
    title: 'Bread at night', titleToo: 'Bread at night', area: 'Travel', words: 'Crust and crumb', word: null
  });
  assert.deepEqual(missing, { word: 'its value is never shown' });
});
