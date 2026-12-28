import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { LoopGuard } from '../src/browser/actions/LoopGuard.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { withCallSignal } from '../src/core/callSignal.js';
import type { PointerActor } from '../src/core/options.js';
import { holdPageMenu, pageMenuHeld } from '../src/core/pageMenu.js';
import { DEFAULT_SAFETY } from '../src/core/safetyTypes.js';
import { WaymarkError } from '../src/errors.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

/** A list whose rows open on a left click and show a menu of their own on contextmenu. */
const ROWS = `<title>Documents</title><body style="margin:0"><button id="row" style="display:block;width:300px;height:60px">Quarterly report</button>
<ul id="menu" role="menu" hidden><li role="menuitem" tabindex="0">Rename</li><li role="menuitem" tabindex="0" onclick="log.push('deleted')">Delete forever</li></ul>
<script>window.log = [];
const row = document.getElementById('row'), menu = document.getElementById('menu');
for (const type of ['click', 'auxclick', 'contextmenu']) row.addEventListener(type, e => log.push([e.type, e.button, e.isTrusted]));
row.addEventListener('contextmenu', e => { e.preventDefault(); menu.hidden = false; });
</script></body>`;
const agent = { agent: 'reader', source: 'declared', transport: 'mcp-http', session: 'reader' } as Actor;

let h: PerceptionHarness, state: RuntimeState;
before(async () => { h = await perceptionHarness({ '/rows': ROWS }); state = (h.runtime as unknown as { s: RuntimeState }).s; });
after(async () => { await h.close(); });
const code = (work: Promise<unknown>) => work.then(() => 'ok', (error: WaymarkError) => error.code ?? error.message);
const presses = async (page: { evaluate(source: string): Promise<unknown> }) => (await page.evaluate('log') as unknown[][]).filter(event => event[0] !== 'auxclick');

for (const way of ['ref', 'selector', 'point', 'batch'] as const) {
  test(`#157: a right click by ${way} is one trusted contextmenu and no primary click`, async () => {
    const { id, page } = await h.open('/rows');
    const target = way === 'ref' ? { ref: refOf((await h.runtime.snapshot(id)).text, /"Quarterly report"/) } : way === 'point' ? { at: { x: 150, y: 30 } } : { selector: '#row' };
    if (way === 'batch') assert.equal((await h.runtime.batch({ page: id, steps: [{ kind: 'click', button: 'right', ...target }] })).ok, true);
    else assert.equal((await h.runtime.act({ page: id, kind: 'click', button: 'right', ...target }) as { button?: string }).button, 'right');
    assert.deepEqual(await presses(page), [['contextmenu', 2, true]]);
    const event = h.runtime.audit.list(10).find(item => item.action === 'click' && item.status === 'success');
    assert.equal((event?.target as { button?: string }).button, 'right', 'the ledger names the button');
    assert.match((await h.runtime.snapshot(id)).text, /menuitem "Rename"/);
  });
}

test('#157: what is chosen from the menu passes the safety gate on its own', async () => {
  const { id, page } = await h.open('/rows');
  h.runtime.setSafetyConfig({ ...DEFAULT_SAFETY, mode: 'review' });
  try {
    await runAs(agent, async () => {
      assert.equal(await code(h.runtime.act({ page: id, kind: 'click', button: 'right', selector: '#row' })), 'ok');
      assert.equal(await code(h.runtime.act({ page: id, kind: 'click', text: 'Delete forever' })), 'CONFIRM_UNAVAILABLE');
      const preview = await h.runtime.act({ page: id, kind: 'click', button: 'right', text: 'Delete forever', dryRun: true }) as { button: string; wouldVerdict: string; assessment: { summary: string } };
      assert.deepEqual([preview.button, preview.wouldVerdict, preview.assessment.summary], ['right', 'confirm', 'right click "Delete forever"']);
    });
  } finally { h.runtime.setSafetyConfig({ ...DEFAULT_SAFETY }); }
  assert.deepEqual(await presses(page), [['contextmenu', 2, true]]);
});

test('#157: a click without a button, and a dry run, are what they were', async () => {
  const { id, page } = await h.open('/rows');
  const result = await h.runtime.act({ page: id, kind: 'click', selector: '#row' }) as { button?: string };
  assert.deepEqual([await presses(page), result.button], [[['click', 0, true]], undefined]);
  await page.evaluate('log.length = 0');
  const preview = await h.runtime.act({ page: id, kind: 'click', button: 'right', selector: '#row', dryRun: true }) as { button: string };
  assert.equal(preview.button, 'right');
  assert.equal((await h.runtime.act({ page: id, kind: 'click', selector: '#row', dryRun: true }) as { button: string }).button, 'left');
  assert.deepEqual(await page.evaluate('log'), []);
});

test('#157: a button nobody knows, or on another action, is refused', async () => {
  const { id, page } = await h.open('/rows');
  assert.equal(await code(h.runtime.act({ page: id, kind: 'click', selector: '#row', button: 'middle' as 'right' })), 'USAGE');
  assert.equal(await code(h.runtime.act({ page: id, kind: 'hover', selector: '#row', button: 'right' })), 'USAGE');
  assert.deepEqual(await page.evaluate('log'), []);
});

test('#157: a pointer provider without a secondary button is refused, not used as a primary click', async () => {
  const { id, page } = await h.open('/rows'), own = state.actor, used: string[] = [];
  state.actor = { manifest: { ...own.manifest, id: 'action.pointer.plain' }, invoke: async () => { used.push('invoke'); }, move: async () => { used.push('move'); } } satisfies PointerActor;
  try {
    for (const extra of [{}, { dryRun: true }]) await assert.rejects(h.runtime.act({ page: id, kind: 'click', button: 'right', selector: '#row', ...extra }), (error: WaymarkError) => error.code === 'UNSUPPORTED' && error.data.provider === 'action.pointer.plain');
    assert.deepEqual(used, []);
    await h.runtime.act({ page: id, kind: 'click', selector: '#row' });
    assert.deepEqual(used, ['invoke'], 'its primary click still works');
  } finally { state.actor = own; }
  assert.deepEqual(await page.evaluate('log'), []);
});

test('#157: a right click cancelled on its way presses nothing', async () => {
  const { id, page } = await h.open('/rows'), own = state.actor, cancel = new AbortController();
  state.actor = { manifest: own.manifest, buttons: own.buttons, move: own.move.bind(own), invoke: input => { cancel.abort(new WaymarkError('USER_ABORTED', 'stopped')); return own.invoke(input); } };
  try { assert.equal(await code(withCallSignal(cancel.signal, () => h.runtime.act({ page: id, kind: 'click', button: 'right', selector: '#row' }))), 'USER_ABORTED'); }
  finally { state.actor = own; }
  assert.deepEqual(await page.evaluate('log'), []);
});

test('#157: a left and a right click on one target are different steps to the loop guard', () => {
  const guard = new LoopGuard(() => ({ ...DEFAULT_SAFETY }));
  assert.notEqual(guard.signatureOf({ page: 1, kind: 'click', ref: 'e1' }), guard.signatureOf({ page: 1, kind: 'click', ref: 'e1', button: 'right' }));
});

test('#157: the window keeps its own menu closed only in the tab an agent right-clicks', () => {
  const release = holdPageMenu(7);
  assert.deepEqual([pageMenuHeld(7), pageMenuHeld(8)], [true, false]);
  release();
  assert.equal(pageMenuHeld(7), true, 'the event arrives just after the click');
});
