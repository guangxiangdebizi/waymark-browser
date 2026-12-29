import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// `select` chooses the option that was named, in the list of the control that was named, or it chooses nothing and says
// why. The lists are built the way component libraries build them.
const COMBO = (id: string, label: string, options: string, more = '') => `<button role="combobox" aria-expanded="false" aria-controls="${id}-list" id="${id}" aria-label="${label}" style="width:200px">Pick</button>
  <ul role="listbox" id="${id}-list" hidden style="border:1px solid" ${more}>${options}</ul><script>(() => {
    const box = document.getElementById('${id}'), list = document.getElementById('${id}-list');
    box.onclick = () => { list.hidden = !list.hidden; box.setAttribute('aria-expanded', String(!list.hidden)); };
    list.onclick = event => { const row = event.target.closest('[role=option]'); if (!row || list.getAttribute('aria-multiselectable')) { if (row) { row.setAttribute('aria-selected', String(row.getAttribute('aria-selected') !== 'true')); box.textContent = [...list.children].filter(o => o.getAttribute('aria-selected') === 'true').map(o => o.textContent).join(', '); } return; }
      box.textContent = row.dataset.short || row.textContent; list.hidden = true; box.setAttribute('aria-expanded', 'false'); };
  })();</script>`;
const COUNTRIES = ['Albania', 'Belgium', 'Chad', 'Denmark', 'Equatorial Guinea', 'Fiji', 'Ghana', 'Greece', 'Guatemala', 'Guinea', 'Guinea-Bissau', 'Guyana', ...Array.from({ length: 300 }, (_, i) => `Island ${i + 1}`), 'Zambia'];
/** Only what is in view is in the page. `named`: the roles, or a list for screen readers of three entries that nobody sees. */
const VIRTUAL = (named: boolean) => `<button role="combobox" aria-expanded="false" aria-controls="vl" id="cb" aria-label="Country" style="width:200px">Pick</button>
  <div id="pop" hidden style="position:absolute;width:240px;border:1px solid">${named ? '' : '<div role="listbox" id="vl" style="width:0;height:0;overflow:hidden"><div role="option" aria-label="Albania">0</div><div role="option" aria-label="Belgium">1</div></div>'}
    <div ${named ? 'role="listbox" id="vl"' : ''} class="view" style="height:120px;overflow-y:${named ? 'auto' : 'hidden'};position:relative"><div class="pad" style="position:relative"></div></div></div><script>
  const names = ${JSON.stringify(COUNTRIES)}, view = document.querySelector('.view'), pad = document.querySelector('.pad'), H = 24; pad.style.height = names.length * H + 'px';
  const draw = () => { const from = Math.floor(view.scrollTop / H); pad.innerHTML = ''; names.slice(from, from + 6).forEach((name, i) => { const row = document.createElement('div'); ${named ? "row.setAttribute('role', 'option');" : ''} row.innerHTML = '<div>' + name + '</div>'; row.style.cssText = 'position:absolute;height:24px;left:0;right:0;top:' + (from + i) * H + 'px'; row.onclick = () => { cb.textContent = name; pop.hidden = true; cb.setAttribute('aria-expanded', 'false'); }; pad.append(row); }); };
  view.onscroll = () => requestAnimationFrame(draw); cb.onclick = () => { pop.hidden = !pop.hidden; cb.setAttribute('aria-expanded', String(!pop.hidden)); if (!pop.hidden) draw(); };</script>`;
const PAGES: Record<string, string> = {
  '/native': `<title>-</title><body><label>Gender <select id="gender"><option value="">Choose</option><option value="f">Female (F)</option><option value="m">Male (M)</option></select></label>
    <label>Country <select id="country"><option value="">Choose</option><option value="au">Australia</option><option value="ru">Russia</option><option value="us">United States</option></select></label>
    <label>City <select id="city"><option>New York City</option><option>New York State</option><option disabled>Boston</option></select></label><label>Month <select id="month"><option>January</option><option>February</option></select></label></body>`,
  '/beside': `<title>-</title><body><ul role="menu"><li role="menuitem" onclick="document.title = 'menu'">Berlin</li><li role="menuitem" onclick="document.title = 'menu'">Paris</li></ul>
    ${COMBO('town', 'Town', '<li role="option">Rome</li><li role="option" data-short="Paris"><b>Paris</b><br><small>France</small></li><li role="option">Paris Hotel</li>')}
    ${COMBO('tags', 'Tags', '<li role="option" aria-selected="true">Red</li><li role="option" aria-selected="false">Green</li>', 'aria-multiselectable="true"')}</body>`,
  '/virtual': `<title>-</title><body>${VIRTUAL(true)}</body>`,
  '/drawn': `<title>-</title><body>${VIRTUAL(false)}</body>`,
  '/framed': `<title>-</title><body><h1>Order</h1><div style="height:200px"></div><iframe src="/beside" width="500" height="400" style="border:10px solid"></iframe></body>`,
  '/search': `<title>-</title><body><input role="combobox" aria-expanded="false" aria-controls="found" id="who" aria-label="Person" value="Old"><ul role="listbox" id="found" hidden></ul><script>
    let timer; const show = rows => { found.innerHTML = rows.map(name => '<li role="option">' + name + '</li>').join(''); found.hidden = false; who.setAttribute('aria-expanded', 'true'); };
    who.onfocus = () => show(['Ann', 'Ben']); who.oninput = () => { clearTimeout(timer); show(['Ann', 'Ben']); timer = setTimeout(() => show(['Carla', 'Carlos', 'Carl'].filter(name => name.startsWith(who.value))), 700); };
    found.onclick = event => { who.value = event.target.textContent; found.hidden = true; who.setAttribute('aria-expanded', 'false'); };</script></body>`
};
interface Reply { outcome: string; outcomeNote?: string }
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; }); });
after(async () => { await h.close(); });
async function open(path: string) {
  const { id, page } = await h.open(path);
  return { id, page, select: (target: Record<string, unknown>, value: string) => h.runtime.act({ page: id, kind: 'select', value, ...target } as never) as unknown as Promise<Reply>, ref: async (pattern: RegExp) => refOf((await h.runtime.snapshot(id)).text, pattern) };
}
const label = (id: string) => `document.getElementById('${id}').selectedOptions[0].label`;

test('a <select> gets the option that is named, or keeps the one it has', { timeout: 60_000 }, async () => {
  const { page, select, ref } = await open('/native');
  const male = await select({ ref: await ref(/Gender/) }, 'Male');
  assert.equal(await page.evaluate(label('gender')), 'Male (M)', 'and not the first one that has "male" in it');
  assert.deepEqual([male.outcome, male.outcomeNote], ['verified', 'The option chosen is "Male (M)".']);
  await assert.rejects(select({ selector: '#country' }, 'UK'), /No option "UK".*Australia \| Russia \| United States/);
  assert.equal(await page.evaluate(label('country')), 'Choose');
  assert.equal((await select({ selector: '#country' }, 'us')).outcome, 'verified', 'the value of an option names it too');
  assert.equal(await page.evaluate(label('country')), 'United States');
  await assert.rejects(select({ selector: '#city' }, 'New York'), (error: { code?: string; message?: string }) => error.code === 'AMBIGUOUS_TARGET' && /New York City \| New York State/.test(error.message ?? ''));
  await assert.rejects(select({ selector: '#city' }, 'Boston'), /switched off/);
  await select({ selector: '#month' }, 'Feb');
  assert.equal(await page.evaluate(label('month')), 'February');
  await select({ selector: '#country' }, '');
  assert.equal(await page.evaluate(label('country')), 'Choose');
});

test('the option is taken from the list of the control, and not from another one on the page', { timeout: 60_000 }, async () => {
  const { page, select, ref } = await open('/beside');
  const paris = await select({ ref: await ref(/"Town"/) }, 'Paris');
  assert.deepEqual(await page.evaluate('[document.title, town.textContent]'), ['-', 'Paris']);
  assert.equal(paris.outcome, 'verified');
  await assert.rejects(select({ selector: '#town' }, 'Berlin'), /No option "Berlin" in the open list; options: Rome \| Paris France \| Paris Hotel/);
  assert.deepEqual(await page.evaluate('[document.title, town.textContent]'), ['-', 'Paris']);
  // A list with several choices: one that is chosen already stays chosen.
  await select({ selector: '#tags' }, 'Red');
  assert.equal(await page.evaluate('document.querySelector("#tags-list [aria-selected=true]").textContent'), 'Red');
  await select({ selector: '#tags' }, 'Green');
  assert.equal(await page.evaluate('tags.textContent'), 'Red, Green');
});

test('a list that holds only what is in view is gone through before part of a name is enough', { timeout: 90_000 }, async () => {
  for (const path of ['/virtual', '/drawn']) {
    const { page, select, ref } = await open(path);
    for (const name of ['Guinea', 'Zambia', 'Belgium', 'Island 217']) {
      await select({ ref: await ref(/"Country"/) }, name);
      assert.equal(await page.evaluate('cb.textContent'), name, path);
    }
  }
});

test('a list in a frame is chosen from like any other', { timeout: 60_000 }, async () => {
  const { page, select, ref } = await open('/framed');
  const inner = page.frames()[1];
  await select({ ref: await ref(/combobox "Town"/) }, 'Rome');
  assert.equal(await inner.evaluate('town.textContent'), 'Rome');
  await select({ selector: '#town', frame: 1 }, 'Paris');
  assert.equal(await inner.evaluate('town.textContent'), 'Paris');
});

test('options that a server finds are waited for, and what the field held before is no part of the search', { timeout: 60_000 }, async () => {
  const { page, select, ref } = await open('/search');
  await select({ ref: await ref(/"Person"/) }, 'Carl');
  assert.equal(await page.evaluate('who.value'), 'Carl');
});
