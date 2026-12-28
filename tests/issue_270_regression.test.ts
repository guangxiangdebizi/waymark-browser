import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

/** One control of each kind: what it is asked to hold, what the page then has, and a role it goes by: that of a snapshot or the accessible one. */
const KINDS: Array<{ id: string; html: string; value: string; held?: unknown; role: string }> = [
  { id: 'date', html: '<input type="date">', value: '2026-12-31', role: 'date' },
  { id: 'time', html: '<input type="time" value="08:15">', value: '18:30', role: 'time' },
  { id: 'datetime-local', html: '<input type="datetime-local">', value: '2026-12-31T18:30', role: 'datetime-local' },
  { id: 'month', html: '<input type="month">', value: '2026-12', role: 'textbox' },
  { id: 'week', html: '<input type="week">', value: '2026-W53', role: 'week' },
  { id: 'color', html: '<input type="color" value="#000000">', value: '#ff8800', role: 'color' },
  { id: 'range', html: '<input type="range" min="0" max="100" value="50">', value: '70', role: 'slider' },
  { id: 'select', html: '<select><option>One</option><option>Two</option><option>Three</option></select>', value: 'Three', role: 'combobox' },
  { id: 'checkbox', html: '<input type="checkbox">', value: 'true', held: true, role: 'checkbox' },
  { id: 'radio', html: '<input type="radio">', value: 'true', held: true, role: 'radio' },
  { id: 'text', html: '<input>', value: 'Lina 你好', role: 'textbox' },
  { id: 'number', html: '<input type="number">', value: '42', role: 'spinbutton' },
];
const nameOf = (id: string) => `The ${id}`;
const LOG = `<script>const seen = {}; for (const type of ['input', 'change']) addEventListener(type, e => { const own = seen[e.target.id] ||= { input: 0, change: 0 }; own[type]++; }, true);
  const heldAll = () => Object.fromEntries([...document.querySelectorAll('[id]')].map(el => [el.id, ['checkbox', 'radio'].includes(el.type) ? el.checked : el.value]));</script>`;
const PAGES: Record<string, string> = {
  '/kinds': `<head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font:16px sans-serif">${KINDS.map(({ id, html }) => `<p><label for="${id}">${nameOf(id)}</label><br>${html.replace(/^<(\w+)/, `<$1 id="${id}"`)}</p>`).join('')}${LOG}</body>`,
  // The usual ways sites draw controls of their own: the box hidden behind its label, ARIA states, lists that open, a field that becomes a date when it gets the focus.
  '/own': `<head><meta name="viewport" content="width=device-width,initial-scale=1"></head><style>p{margin:14px} .box{position:absolute;opacity:0;width:0;height:0} [role=switch],[role=checkbox]{display:inline-block;padding:8px;border:1px solid} ul{border:1px solid;width:160px} li{padding:8px}</style><body style="font:16px sans-serif">
    <p><label><input type="checkbox" class="box" id="agree"><span>I agree</span></label></p>
    <p><button role="switch" id="news" aria-checked="false">News</button> <span role="checkbox" tabindex="0" id="quiet" aria-checked="false">Quiet</span></p>
    <p><span role="combobox" tabindex="0" id="size" aria-label="Size" aria-expanded="false">Small</span></p>
    <p><input role="combobox" id="city" aria-label="City" readonly aria-expanded="false" value="Rome"></p>
    <p><textarea role="combobox" id="search" aria-label="Search" aria-autocomplete="list"></textarea></p>
    <p><input id="when" placeholder="When" onfocus="this.type='date'"></p>
    <p><span class="wrap" style="display:inline-block;padding:4px"><i>at</i> <input type="time" id="inside" value="08:00"></span></p>
    <script>const $ = id => document.getElementById(id);
      for (const id of ['news', 'quiet']) $(id).onclick = () => $(id).setAttribute('aria-checked', String($(id).getAttribute('aria-checked') !== 'true'));
      for (const [id, options] of [['size', ['Small', 'Medium', 'Large']], ['city', ['Rome', 'Bern']]]) $(id).onclick = () => {
        const list = document.createElement('ul'); list.setAttribute('role', 'listbox'); $(id).setAttribute('aria-expanded', 'true');
        for (const text of options) { const li = list.appendChild(document.createElement('li')); li.setAttribute('role', 'option'); li.textContent = text; li.onclick = () => { if (id === 'size') $(id).textContent = text; else $(id).value = text; list.remove(); $(id).setAttribute('aria-expanded', 'false'); }; }
        $(id).after(list);
      };
      const on = id => $(id).getAttribute('aria-checked') === 'true';
      const state = () => ({ agree: $('agree').checked, news: on('news'), quiet: on('quiet'), size: $('size').textContent, city: $('city').value, search: $('search').value, when: $('when').value, inside: $('inside').value });</script></body>`,
  '/watched': `<head><meta name="viewport" content="width=device-width,initial-scale=1"></head><style>p{margin:30px}</style><body style="font:16px sans-serif">
    <p><input type="date" id="day" onclick="this.showPicker()"></p><p><input type="color" id="shade"></p><p><input type="range" id="level"></p><p><input id="note"></p>
    <script>const pressed = {}, over = new Set(), events = {}, set = ['day', 'shade', 'level'];
      addEventListener('pointerdown', e => { if (set.includes(e.target.id)) pressed[e.target.id] = e.pointerType; }, true); addEventListener('mousemove', e => { if (set.includes(e.target.id)) over.add(e.target.id); }, true);
      for (const type of ['input', 'change']) addEventListener(type, e => { if (set.includes(e.target.id)) events[e.target.id] = ((events[e.target.id] || '') + ' ' + type).trim(); }, true);
      const told = () => ({ held: Object.fromEntries([...document.querySelectorAll('input')].map(i => [i.id, i.value])), open: [...document.querySelectorAll('input:open')].map(i => i.id), pressed, over: [...over].sort(), events });</script></body>`,
  '/nested': `<body><iframe srcdoc="<label>Day <input type='date'></label>"></iframe><x-time></x-time><x-colour></x-colour><script>
    document.querySelector('x-time').attachShadow({ mode: 'open' }).innerHTML = '<b>at</b> <input type="time">'; document.querySelector('x-colour').attachShadow({ mode: 'open' }).innerHTML = '<input type="color" aria-label="Shadow colour">';</script></body>`
};

let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness(PAGES, config => {
    config.profiles = { phone: { cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7', orientation: 'portrait' } } } as never;
    config.browser.profilesRoot = join(config.browser.userDataDir, '..', 'profiles');
    config.browser.inputRules = undefined; // a page of this machine: no pauses
  });
});
after(async () => { await h.close(); });

const open = async (path: string, profile?: string) => {
  const { id } = await h.runtime.tabs('new', undefined, h.base + path, profile ? { profile } : undefined) as { id: number }, page = await h.runtime.getPage(id);
  return { id, page, act: (input: Record<string, unknown>) => h.runtime.act({ page: id, ...input } as never) as Promise<any>, held: () => page.evaluate('heldAll()'), seen: () => page.evaluate('seen') as Promise<Record<string, { input: number; change: number }>> };
};
const wanted = Object.fromEntries(KINDS.map(({ id, value, held }) => [id, held ?? value]));
/** Only text is entered key by key. */
const once = Object.fromEntries(KINDS.filter(({ id }) => id !== 'text' && id !== 'number').map(({ id }) => [id, { input: 1, change: 1 }]));

const WAYS: Record<string, (kind: (typeof KINDS)[number], snapshot: string) => Record<string, unknown>> = {
  ref: ({ id, value }, snapshot) => ({ fields: [{ ref: refOf(snapshot, new RegExp(`"${nameOf(id)}"`)), value }] }),
  selector: ({ id, value }) => ({ selector: `[id="${id}"]`, value }),
  'role and name': ({ id, value, role }) => ({ find: { role, name: nameOf(id), exact: true }, value }),
};

for (const profile of [undefined, 'phone']) for (const [way, target] of Object.entries(WAYS)) for (const door of ['act', 'batch']) {
  test(`#270: every kind of field takes its value ${profile ? 'by touch' : 'with a mouse'}, by ${way}, in ${door}`, async () => {
    const { id, act, held, seen } = await open('/kinds', profile), { text } = await h.runtime.snapshot(id);
    const steps = KINDS.map(kind => ({ kind: 'fill', ...target(kind, text) }));
    const said: Record<string, unknown> = {};
    if (door === 'act') for (const [i, step] of steps.entries()) said[KINDS[i].id] = await act(step).then(done => done.outcome, error => String(error.message ?? error));
    else for (const { step, outcome, error } of (await h.runtime.batch({ page: id, steps } as never) as any).steps) said[KINDS[step].id] = outcome ?? error;
    assert.deepEqual([said, await held()], [Object.fromEntries(KINDS.map(({ id }) => [id, 'verified'])), wanted]);
    const { text: _t, number: _n, ...others } = await seen();
    assert.deepEqual(others, once, 'the page is told once of each');
    await h.runtime.tabs('close', id);
  });
}

const SET = KINDS.filter(({ id }) => ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(id));
for (const profile of [undefined, 'phone']) test(`#270: "type" and a field named by its focus are no other case, ${profile ? 'by touch' : 'with a mouse'}`, async () => {
  const { id, page, act, held } = await open('/kinds', profile), before = await held() as Record<string, unknown>;
  for (const { id: field, value } of SET) assert.equal((await act({ kind: 'type', selector: `[id="${field}"]`, value })).outcome, 'verified', field);
  assert.deepEqual(await held(), { ...before, ...Object.fromEntries(SET.map(({ id: field, value }) => [field, value])) });
  await page.evaluate(`document.getElementById('date').focus()`);
  assert.equal((await act({ kind: 'type', value: '2027-01-15' })).outcome, 'verified');
  assert.equal(await page.evaluate(`document.getElementById('date').value`), '2027-01-15');
  await h.runtime.tabs('close', id);
});

test('#270: a value the field does not take is refused with the form it takes, and nothing is changed', async () => {
  const { id, act, held, seen } = await open('/kinds'), before = await held();
  for (const [field, value, said] of [['date', '31.12.2026', '2026-12-31'], ['time', '6:30 pm', '18:30'], ['color', 'orange-ish', '#ff8800'], ['range', '150', 'from 0 to 100 in steps of 1'], ['week', '2026-53', '2026-W53']]) {
    await assert.rejects(act({ kind: 'fill', selector: `[id="${field}"]`, value }), (error: any) => error.code === 'USAGE' && error.message.includes(said) && error.message.endsWith('the field was not changed.') && !error.message.includes(value), field);
  }
  assert.deepEqual([await held(), await seen()], [before, {}]);
  // What the browser itself understands is taken, and an empty date is a wish too.
  assert.equal((await act({ kind: 'fill', selector: '#color', value: '#FF8800' })).outcome, 'verified');
  assert.equal((await act({ kind: 'fill', selector: '#time', value: '' })).outcome, 'verified');
  assert.deepEqual(await held(), { ...before as object, color: '#ff8800', time: '' });
  await h.runtime.tabs('close', id);
});

for (const profile of [undefined, 'phone']) test(`#270: a box that shows only its label, a switch and lists of one's own make, ${profile ? 'by touch' : 'with a mouse'}`, async () => {
  const { id, page, act } = await open('/own', profile), state = () => page.evaluate('state()');
  const all = { agree: true, news: true, quiet: true, size: 'Large', city: 'Bern', search: 'blue shoes', when: '2026-12-31', inside: '18:30' };
  const wishes: Array<[RegExp | undefined, Record<string, unknown>, string]> = [
    [/"I agree"/, { find: { role: 'checkbox', name: 'I agree' } }, 'true'], [/"News"/, { find: { role: 'switch', name: 'News' } }, 'true'], [/"Quiet"/, { selector: '#quiet' }, 'true'],
    [/"Size"/, { selector: '#size' }, 'Large'], [/"City"/, { selector: '#city' }, 'Bern'], [/"Search"/, { selector: '#search' }, 'blue shoes'], [/"When"/, { selector: '#when' }, '2026-12-31'], [undefined, { selector: '.wrap' }, '18:30']
  ];
  for (const by of ['ref', 'query'] as const) {
    await page.reload();
    const { text } = await h.runtime.snapshot(id);
    // Twice: a box that is ticked already stays so.
    for (const round of [1, 2]) for (const [line, query, value] of wishes) {
      const done = await act(by === 'ref' && line ? { kind: 'fill', fields: [{ ref: refOf(text, line), value }] } : { kind: 'fill', ...query, value });
      assert.notEqual(done.outcome, 'failed', `${by} ${round} ${line} ${JSON.stringify(done.evidence)}`);
    }
    assert.deepEqual(await state(), all, by);
  }
  await h.runtime.tabs('close', id);
});

for (const profile of [undefined, 'phone']) test(`#270: a page is pointed at as its device does it, and no picker stays open, ${profile ? 'by touch' : 'with a mouse'}`, async () => {
  const { id, page, act } = await open('/watched', profile);
  for (const [field, value] of [['day', '2026-12-31'], ['shade', '#ff8800'], ['level', '70']]) {
    assert.equal((await act({ kind: 'fill', selector: `#${field}`, value })).outcome, 'verified', field);
    // The day opens the browser's picker on a click; while it is open it takes every key.
    assert.deepEqual((await page.evaluate('told()') as { open: string[] }).open, [], field);
  }
  assert.equal((await act({ kind: 'fill', selector: '#note', value: 'after' })).outcome, 'verified');
  assert.deepEqual(await page.evaluate('told()'), {
    held: { day: '2026-12-31', shade: '#ff8800', level: '70', note: 'after' }, open: [],
    // The browser makes a mouse of every tap, for pages that know nothing else.
    pressed: profile ? { day: 'touch' } : {}, over: profile ? ['day'] : ['day', 'level', 'shade'], events: { day: 'input change', shade: 'input change', level: 'input change' }
  });
  await h.runtime.tabs('close', id);
});

test('#270: fields in a frame and in an open shadow root are filled the same way', async () => {
  const { id, page, act } = await open('/nested');
  assert.equal((await act({ kind: 'fill', selector: 'input[type=date]', frame: 1, value: '2026-12-31' })).outcome, 'verified');
  assert.equal((await act({ kind: 'fill', selector: 'x-time', value: '18:30' })).outcome, 'verified');
  assert.equal((await act({ kind: 'fill', find: { name: 'Shadow colour' }, value: '#ff8800' })).outcome, 'verified');
  assert.deepEqual(await page.evaluate(`[frames[0].document.querySelector('input').value, ...[...document.querySelector('x-time').shadowRoot.querySelectorAll('input'), ...document.querySelector('x-colour').shadowRoot.querySelectorAll('input')].map(i => i.value)]`), ['2026-12-31', '18:30', '#ff8800']);
  await h.runtime.tabs('close', id);
});
