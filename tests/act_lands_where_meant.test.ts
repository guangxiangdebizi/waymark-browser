import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// An act goes to the element that was meant and to nothing else, however the page is laid out and whatever it does while
// the pointer is on its way. Each page says in its title what was really clicked.
const says = (what: string) => `onclick="event.stopPropagation(); top.document.title = '${what}'"`;
const LATE = (change: string) => `<script>let moved = 1; addEventListener('mousemove', () => { if (moved) return; moved = 1; setTimeout(() => { ${change} }, 60); });</script>`;
const PAGES: Record<string, string> = {
  '/masked': `<title>-</title><body style="margin:0"><div style="height:200px"></div><button ${says('save')}>Save</button><div style="height:1500px"></div><button id="low" ${says('low')}>Low button</button>
    <div ${says('mask')} style="position:fixed;inset:0;background:rgba(0,0,0,.4)">Please wait</div></body>`,
  '/shift': `<title>-</title><style>button{display:block;width:260px;height:40px;margin:4px}</style><body><div id="ad"></div>
    <button ${says('keep')}>Keep account</button><button ${says('archive')}>Archive</button><button ${says('delete')}>Delete account</button>${LATE("ad.style.height = '46px'")}</body>`,
  '/inside': `<body style="margin:0"><button ${says('inside')} style="width:200px;height:40px">Inside</button></body>`,
  '/frame-shift': `<title>-</title><body style="margin:0"><div id="ad"></div><iframe src="/inside" width="300" height="60" style="border:0"></iframe>
    <button style="display:block;width:300px;height:60px" ${says('below')}>Below</button>${LATE("ad.style.height = '60px'")}</body>`,
  '/frame-covered': `<title>-</title><body style="margin:0"><iframe src="/inside" width="300" height="60" style="border:0"></iframe><div ${says('cover')} style="position:absolute;left:0;top:0;width:300px;height:60px">Sign in first</div></body>`,
  '/small': `<title>-</title><body style="margin:0;height:200px" ${says('missed')}><button ${says('small')} style="position:absolute;left:0;top:0;width:60px;height:24px;padding:0">Small</button></body>`,
  '/frame-padded': `<title>-</title><body><iframe src="/small" width="300" height="100" style="border:30px solid;padding:20px"></iframe></body>`,
  '/tall': `<title>-</title><body style="margin:0"><div style="height:3000px"></div><button ${says('far')}>Far down</button><div style="height:3000px"></div></body>`,
  '/frame-tall': `<title>-</title><body><iframe src="/tall" width="400" height="6100" style="border:0"></iframe></body>`,
  '/bar': `<title>-</title><body style="margin:0"><header style="position:sticky;top:0;height:120px;background:#ccc;z-index:2" ${says('bar')}>Bar</header>
    <div style="height:300px"></div><button id="t" ${says('target')}>Target</button><p><input id="field" aria-label="Field"></p><div style="height:2000px"></div></body>`,
  '/cards': `<title>-</title><style>.card{position:relative;width:300px;height:120px;border:1px solid;margin:8px} .over{position:absolute;inset:0}</style><body>
    <div class="card"><h3>Blue kettle</h3><a class="over" href="#k" ${says('kettle')} aria-label="Look at it"></a></div>
    <div class="card" style="width:140px;height:40px"><button ${says('look')} style="width:100%;height:100%">Choose a picture</button><input class="over" type="file" ${says('picker')} style="opacity:0;width:100%"></div>
    <div class="card"><p style="margin:0;width:150px">Quarterly report</p><div class="over" style="inset:auto auto auto 0;top:0;width:200px;height:30px;background:#eee" role="menuitem" ${says('remove')}>Remove it</div></div>
    <style>.quick{display:none} .card:hover .quick{display:block}</style><div class="card" ${says('lamp')}><a href="/shift" onclick="event.preventDefault()" style="display:block;height:100%">Red lamp</a><div class="over quick">Quick look</div></div></body>`,
  '/tip': `<title>-</title><body><button onmouseenter="tip.hidden = false; document.title = 'tip'">Help</button><div id="tip" hidden style="position:fixed;inset:0">What it is for</div></body>`,
  '/bin': `<title>-</title><body style="margin:0"><div tabindex="0" id="card" style="position:absolute;left:300px;top:50px;width:100px;height:40px">Task</div><button id="bin" style="width:200px;height:3000px">Bin</button><script>
    addEventListener('mousedown', event => { window.held = event.target.id; }); addEventListener('mouseup', event => { document.title = held + ' to ' + event.target.id; });</script></body>`
};
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES, config => { config.browser.typing = { ...config.browser.typing, typoChance: 0 }; }); });
after(async () => { await h.close(); });

async function open(path: string) {
  const { id, page } = await h.open(path);
  const act = (input: Record<string, unknown>) => h.runtime.act({ page: id, ...input } as never) as unknown as Promise<{ outcome: string }>;
  const ref = async (pattern: RegExp) => refOf((await h.runtime.snapshot(id)).text, pattern);
  // The pointer starts far away, so that it is under way for a while.
  const away = async () => { await act({ kind: 'hover', at: { x: 700, y: 500 } }); await page.evaluate('document.title = "-"; moved = 0; ad.style.height = 0;'); };
  return { id, page, act, ref, away, clicked: () => page.title() };
}
const covered = (error: { code?: string; message?: string; data?: { reason?: string } }) => error.code === 'TARGET_DRIFT' && error.data?.reason === 'occluded' && /covered by/.test(error.message ?? '');

test('what lies over a target is not clicked in its place', { timeout: 90_000 }, async () => {
  for (const target of [{ text: 'Save' }, { selector: '#low' }, { role: 'button', name: 'Low button' }, { ref: /"Save"/ }, { ref: /"Low button"/ }]) {
    const { act, ref, clicked } = await open('/masked');
    await assert.rejects(act({ kind: 'click', ...'ref' in target ? { ref: await ref(target.ref!) } : target }), covered, JSON.stringify(target));
    assert.equal(await clicked(), '-');
  }
  const masked = await open('/masked'), file = join(h.dir, 'note.txt');
  writeFileSync(file, 'x');
  await assert.rejects(h.runtime.upload(masked.id, undefined, [file], { text: 'Save' }), covered);
  assert.equal(await masked.clicked(), '-');
  const { act, ref, clicked } = await open('/frame-covered');
  await assert.rejects(act({ kind: 'click', ref: await ref(/"Inside"/) }), covered);
  await assert.rejects(act({ kind: 'click', text: 'Inside', frame: 1 }), covered);
  assert.equal(await clicked(), '-');
});

test('a target that moves while the pointer is on its way is clicked where it is by then', { timeout: 90_000 }, async () => {
  for (const [path, name, title] of [['/shift', 'Archive', 'archive'], ['/frame-shift', 'Inside', 'inside']]) {
    const { act, ref, away, clicked } = await open(path);
    const known = await ref(new RegExp(`"${name}"`));
    for (const target of [{ ref: known }, { text: name, ...(path === '/shift' ? {} : { frame: 1 }) }]) {
      await away();
      await act({ kind: 'click', ...target });
      assert.equal(await clicked(), title, `${path} ${JSON.stringify(target)}`);
    }
  }
});

test('a target in a frame is hit whatever the frame has around it and however long it is', { timeout: 90_000 }, async () => {
  for (const [path, name, title] of [['/frame-padded', 'Small', 'small'], ['/frame-tall', 'Far down', 'far']]) for (const by of ['ref', 'text']) {
    const { act, ref, clicked } = await open(path);
    await act({ kind: 'click', ...by === 'ref' ? { ref: await ref(new RegExp(`"${name}"`)) } : { text: name, frame: 1 } });
    assert.equal(await clicked(), title, `${path} by ${by}`);
  }
});

test('a bar that stays at the top hides nothing from an act: the target is scrolled clear of it', { timeout: 90_000 }, async () => {
  const { page, act, ref, clicked } = await open('/bar');
  const target = await ref(/"Target"/), field = await ref(/"Field"/);
  await page.evaluate('scrollTo(0, 340)');
  assert.ok(await page.evaluate('t.getBoundingClientRect().top >= 0 && t.getBoundingClientRect().bottom < 120'), 'it is under the bar');
  await act({ kind: 'click', ref: target });
  assert.equal(await clicked(), 'target');
  await page.evaluate('scrollTo(0, 380)');
  await act({ kind: 'fill', fields: [{ ref: field, value: 'words' }] });
  assert.deepEqual([await clicked(), await page.evaluate('field.value')], ['target', 'words'], 'the bar was not clicked');
});

test('what is dragged is let go on the part of its goal that is in view', { timeout: 60_000 }, async () => {
  const { act, ref, clicked } = await open('/bin');
  await act({ kind: 'drag', ref: await ref(/"Task"/), to: await ref(/"Bin"/) });
  assert.equal(await clicked(), 'card to bin');
});

test('in a card the link over the text takes the click, and a field nobody sees the one on its look', { timeout: 90_000 }, async () => {
  const tip = await open('/tip');
  await tip.act({ kind: 'hover', text: 'Help' });
  assert.equal(await tip.clicked(), 'tip', 'a hover has done its work when something shows over its target');
  const { page, act, ref, clicked } = await open('/cards');
  for (const [target, title] of [[{ text: 'Blue kettle' }, 'kettle'], [{ text: 'Choose a picture' }, 'picker'], [{ ref: await ref(/"Choose a picture"/) }, 'picker'], [{ ref: await ref(/"Red lamp"/) }, 'lamp']] as const) {
    await page.evaluate('document.title = "-"');
    await act({ kind: 'click', ...target });
    assert.equal(await clicked(), title);
  }
  await page.evaluate('document.title = "-"');
  await assert.rejects(act({ kind: 'click', text: 'Quarterly report' }), covered);
  assert.equal(await clicked(), '-', 'an entry of a menu that happens to lie there is something else');
});
