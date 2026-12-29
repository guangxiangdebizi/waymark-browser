import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refLines, refOf, type PerceptionHarness } from './fixtures/perception.js';

// A snapshot lists what a person sees at that moment, in the state in which they see it. The pages lay things out the way
// component libraries do: menus that leave the bar they stand in, links without a box, looks that come from ARIA states.
const says = (what: string) => `onclick="document.title = '${what}'; return false"`;
const PAGES: Record<string, string> = {
  '/laid-out': `<title>-</title><style>.bar{overflow:hidden;height:40px;width:300px;border:1px solid} .shut{height:0;overflow:hidden}</style><body>
    <div class="bar"><button>Menu</button><div style="position:fixed;top:120px;left:20px"><button ${says('fixed')}>Fixed entry</button></div></div>
    <div class="bar" style="height:20px"><div style="position:absolute;top:220px;left:20px"><button ${says('absolute')}>Absolute entry</button></div></div>
    <div class="shut"><div popover="manual" id="tip" style="top:300px"><button ${says('popover')}>Popover entry</button></div><dialog id="ask" aria-label="Sure?"><button ${says('dialog')}>Yes, delete</button></dialog></div>
    <div class="shut" style="position:relative"><button>Folded away</button><div style="position:absolute;top:0"><button>Folded away too</button></div></div>
    <div class="shut"><div style="height:200px;overflow:auto"><button>In a folded list</button><div style="height:500px"></div></div></div>
    <div style="transform:scale(1)" class="shut"><div style="position:fixed;top:0"><button>Fixed in a folded box</button></div></div><script>tip.showPopover()</script></body>`,
  '/no-box': `<title>-</title><style>.card{position:relative;width:200px;height:60px;border:1px solid;margin:4px} .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}</style><body>
    <a class="sr" href="#content"><span>Skip to content</span></a><a style="display:contents" href="#1" ${says('contents')}><div class="card">Card one</div></a>
    <div class="card"><a href="#2" ${says('inset')}><span style="position:absolute;inset:0;background:#eef">Card two</span></a></div>
    <a href="#3" ${says('float')}><span style="float:left;padding:8px;border:1px solid">Card three</span></a><br clear="all">
    <div class="card"><a href="#4" style="display:block" ${says('photo')}><img alt="Card four" style="position:absolute;inset:0;width:100%;height:100%"></a></div>
    <div style="height:2000px"></div><button style="display:contents" ${says('far')}><span style="padding:8px;border:1px solid">Far below</span></button></body>`,
  '/twice': `<title>-</title><body><nav style="max-height:0;overflow:hidden"><a href="#m" ${says('folded')}>Log in</a></nav><nav><a href="#d" ${says('shown')}>Log in</a></nav>
    <p><span style="opacity:0" onmouseover="this.style.opacity = 1"><button ${says('hover')}>Remove row</button></span></p></body>`
};
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES); });
after(async () => { await h.close(); });
const open = async (path: string) => {
  const { id, page } = await h.open(path), snap = async () => (await h.runtime.snapshot(id)).text;
  return { page, snap, lines: async () => refLines(await snap()).map(line => line.replace(/^\[ref=e\d+\] /, '')), click: (target: Record<string, unknown>) => h.runtime.act({ page: id, kind: 'click', ...target } as never) };
};

test('what leaves a box that clips is listed, and what the box hides is not', { timeout: 60_000 }, async () => {
  const { page, snap, lines, click } = await open('/laid-out');
  assert.deepEqual(await lines(), ['button "Menu"', 'button "Fixed entry"', 'button "Absolute entry"', 'button "Popover entry"']);
  for (const [name, title] of [['Fixed entry', 'fixed'], ['Absolute entry', 'absolute'], ['Popover entry', 'popover']]) {
    await click({ ref: refOf(await snap(), new RegExp(name)) });
    assert.equal(await page.title(), title);
  }
  await page.evaluate('ask.showModal()');
  const text = await snap();
  assert.match(text, /"Sure\?"/, 'the dialog is announced');
  await click({ ref: refOf(text, /Yes, delete/) });
  assert.equal(await page.title(), 'dialog');
});

test('a control without a box of its own is where the things in it are', { timeout: 60_000 }, async () => {
  const { page, snap, lines, click } = await open('/no-box');
  assert.deepEqual(await lines(), ['a "Card one"', 'a "Card two"', 'a "Card three"', 'a "Card four"', 'button "Far below"']);
  for (const [name, title] of [['Card one', 'contents'], ['Card two', 'inset'], ['Card three', 'float'], ['Card four', 'photo'], ['Far below', 'far']]) {
    await page.evaluate('scrollTo(0, 0)');
    await click({ ref: refOf(await snap(), new RegExp(name)) });
    assert.equal(await page.title(), title);
  }
});

test('of two things with the same name the one on show is meant', { timeout: 60_000 }, async () => {
  const { page, click } = await open('/twice');
  await click({ text: 'Log in' });
  assert.equal(await page.title(), 'shown');
  await click({ text: 'Remove row' });
  assert.equal(await page.title(), 'hover', 'and what only shows under the pointer is found as well');
});
