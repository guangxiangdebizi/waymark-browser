import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { scrollPage } from '../src/browser/actions/scrollAction.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_SAFETY, type ConfirmDecision, type ConfirmRequest } from '../src/core/safetyTypes.js';
import { createMcpServer } from '../src/mcp/server.js';
import type { AppConfig } from '../src/types.js';

const LOG = `<script>
  window.hits = [];
  for (const type of ['click', 'mousemove']) document.addEventListener(type, e => {
    window.hits.push({ type, x: e.clientX, y: e.clientY, id: e.target.id, on: e.target.closest('[data-on]')?.dataset.on });
  }, true);
</script>`;

const PAGES: Record<string, string> = {
  '/text': `<div id="app"><div id="shell" style="height:1400px">
    <div>首页 内容管理</div>
    <div><div><div id="leaf" style="width:120px">获取验证码</div></div></div>
    <div id="chapters"><div><span id="chapter">为进度条增加章节信息</span></div></div>
    <button data-on="go" id="go"><span><span>立即</span><span>推广</span></span></button>
    <button data-on="send" id="send"><span>提交</span> <span>3</span></button>
    <a data-on="link" href="#x" id="link"><span>Open report</span> (3)</a>
    <div data-on="role" role="button" id="role"><span>Publish</span></div>
    <div data-on="card" onclick="0" id="card" style="width:600px;height:200px"><div>A long card title that says a lot</div><div>and more text of it</div><span id="fav">收藏</span></div>
    <label id="agree"><input type="checkbox" id="box"><span>我已阅读</span></label>
    <button class="pick" data-on="A">选择</button><button class="pick" data-on="B">选择</button>
    <div><div><div class="two" data-on="C">两个</div></div><div><div class="two" data-on="D">两个</div></div></div>
    <div id="wide" style="padding:60px 0 300px"><h3 id="heading">Only heading</h3></div>
  </div></div>`,
  '/scroll': `<body style="height:9000px;margin:0">
    <div id="modal" role="dialog" style="position:fixed;left:40px;top:40px;width:400px;height:400px;overflow:auto;background:#fff">
      <div style="height:120px"><button>Accept terms</button></div>
      <div id="inner" style="margin:0 40px;height:200px;overflow:auto;background:#eee"><div style="height:3000px">inner</div></div>
      <div style="height:5000px"></div>
    </div>
    <div id="frame" role="button" aria-label="Plain" style="position:fixed;left:500px;top:40px;width:300px;height:400px;background:#fff">
      <h2>Header</h2><div id="body" style="height:300px;overflow:auto"><div style="height:4000px;width:2000px">body</div></div>
    </div>`,
  '/points': `<body style="margin:0;height:5000px">
    <div id="host" role="button" aria-label="Host" data-on="host" style="position:absolute;left:30px;top:40px;width:900px;height:160px;background:#ddd">
      <button id="danger" data-on="danger" style="position:absolute;left:400px;top:30px;width:120px;height:40px">Delete account</button>
    </div>
    <p style="position:absolute;top:220px;width:200px;margin:0;font:16px/24px monospace">aaaaaaaaaaaaaaa <a id="wrapped" data-on="wrapped" href="#w">link text that wraps</a></p>
    <iframe id="embed" srcdoc="<button>Pay</button>" style="position:absolute;left:30px;top:330px;width:200px;height:100px"></iframe>
    <div id="tall" role="button" aria-label="Tall" data-on="tall" style="position:absolute;left:30px;top:1000px;width:300px;height:3000px;background:#eef">
      <button id="late" data-on="late" style="position:absolute;left:0;top:2500px;width:300px;height:60px;z-index:2">Delete late</button>
      <div style="position:absolute;left:0;top:2500px;width:300px;height:60px">plain</div>
    </div>`,
  '/fields': `<input id="q1"><input id="q2"><input id="q3"><input id="q4" value="old">
    <label>Name <input id="named"></label>
    <button id="pick" onclick="document.getElementById('file').click()">Choose file</button>
    <button id="late" onclick="setTimeout(() => document.getElementById('file').click(), 90)">Choose later</button>
    <input type="file" id="file" hidden multiple>`
};

let dir: string, server: Server, base: string, config: AppConfig, audit: AuditLog, runtime: BrowserRuntime, client: Client;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wm-issue72-'));
  server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html>${PAGES[req.url ?? ''] ?? ''}${LOG}`); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const form = join(dir, 'form.json');
  writeFileSync(form, JSON.stringify({ settingsFile: join(dir, 'settings.json') }));
  config = loadConfig('server', { form, local: join(dir, 'absent.json'), quiet: true });
  // settleMs and the mouse trajectory stay at their defaults: the latency test is about them.
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  config.capabilities.pacing = 'action.pacing.off';
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  audit = new AuditLog(config.audit.directory);
  const capabilities = await createCapabilities(config);
  runtime = new BrowserRuntime(config, audit, capabilities);
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'issue-72', version: '1' });
  await Promise.all([createMcpServer(runtime, new ChallengeBroker(runtime, config, capabilities)).connect(theirs), client.connect(ours)]);
});

after(async () => {
  await client?.close().catch(() => undefined);
  await runtime?.close();
  server?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined);
});

async function open(path: string): Promise<{ id: number; page: Page }> {
  const { id } = await runtime.tabs('new', undefined, base + path) as { id: number };
  return { id, page: await runtime.getPage(id) };
}
interface Hit { type: string; x: number; y: number; id: string; on?: string }
const lastClick = async (page: Page) => (await page.evaluate('window.hits.filter(h => h.type === "click")') as Hit[]).at(-1);
const lastMove = async (page: Page) => (await page.evaluate('window.hits.filter(h => h.type === "mousemove")') as Hit[]).at(-1);
const act = (input: Record<string, unknown>) => runtime.act(input as never) as Promise<any>;
const code = (wanted: string, text?: RegExp) => (err: any) => { assert.equal(err.code, wanted, err.message); if (text) assert.match(err.message, text); return true; };
async function refOf(id: number, name: string): Promise<string> {
  const found = Object.values((await runtime.snapshot(id)).refs).find(ref => ref.name.includes(name));
  assert.ok(found, `${name} is in the snapshot`);
  return found.ref;
}
async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const text = ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text;
  const body = /^\[UNTRUSTED_PAGE_CONTENT[^\]]*\]\n([\s\S]*)\n\[END_UNTRUSTED/.exec(text);
  return body ? JSON.parse(body[1]) : { raw: text };
}

test('#72-1a: nested wrappers around one text are one target, the innermost', async () => {
  const { id, page } = await open('/text');
  await act({ page: id, kind: 'click', text: '获取验证码', exact: true });
  assert.equal((await lastClick(page))?.id, 'leaf');
  await act({ page: id, kind: 'click', text: '获取验证码' });
  assert.equal((await lastClick(page))?.id, 'leaf');
  // Not exact either: the page shell and its (at most three-child) sections contain this text too.
  await act({ page: id, kind: 'click', text: '增加章节信息' });
  assert.equal((await lastClick(page))?.id, 'chapter');
});

test('#72-1b: separate siblings stay ambiguous, with one candidate each', async () => {
  const { id, page } = await open('/text');
  for (const [text, second] of [['选择', 'B'], ['两个', 'D']]) {
    await assert.rejects(act({ page: id, kind: 'click', text, exact: true }), (err: any) => {
      assert.equal(err.code, 'AMBIGUOUS_TARGET', err.message);
      assert.equal(err.data.candidates.length, 2);
      return true;
    });
    await act({ page: id, kind: 'click', text, nth: 1 });
    assert.equal((await lastClick(page))?.on, second);
  }
});

test('#72-1c: a control wins over the text inside it, a card does not', async () => {
  const { id, page } = await open('/text');
  const facts = (text: string) => runtime.guards.observation.probeTargetFacts(page, { page: id, kind: 'click', text });
  for (const [text, tag, on] of [['立即推广', 'button', 'go'], ['提交', 'button', 'send'], ['Open report', 'a', 'link'], ['Publish', 'div', 'role']]) {
    // The safety gate resolves the query on its own (ObservationTracker): it must see the same control.
    assert.equal((await facts(text)).tag, tag, text);
    await act({ page: id, kind: 'click', text });
    assert.equal((await lastClick(page))?.on, on);
  }
  assert.equal((await facts('提交')).isSubmit, true);
  assert.equal((await facts('Publish')).role, 'button');
  await act({ page: id, kind: 'click', text: '收藏' });
  assert.equal((await lastClick(page))?.id, 'fav', 'the card around it would have been hit somewhere else');
  await act({ page: id, kind: 'click', text: '我已阅读' });
  assert.equal(await page.locator('#box').isChecked(), true);
});

test('#72-1d: text in an element that is no candidate itself is hit where it stands, not in the middle of its container', async () => {
  const { id, page } = await open('/text');
  await act({ page: id, kind: 'click', text: 'Only heading' });
  assert.equal((await lastClick(page))?.id, 'heading');
});

test('#72-2a: scroll honours dx/dy, negative ones too, and keeps amount/direction without them', async () => {
  const { id, page } = await open('/scroll');
  // At a scale of 1.5 a page stands on thirds of a pixel.
  const y = () => page.evaluate('Math.round(scrollY)') as Promise<number>;
  await act({ page: id, kind: 'scroll', dy: 2500 });
  assert.equal(await y(), 2500);
  await act({ page: id, kind: 'scroll', dy: -600 });
  assert.equal(await y(), 1900);
  await act({ page: id, kind: 'scroll', direction: 'up', amount: 2 });
  assert.equal(await y(), 1580);
  await act({ page: id, kind: 'scroll' });
  assert.equal(await y(), 2060);
  await runtime.batch({ page: id, steps: [{ kind: 'scroll', dy: 333 }] });
  assert.equal(await y(), 2393);
  await assert.rejects(act({ page: id, kind: 'scroll', dy: Number.NaN }), code('USAGE', /dy must be a number/));
});

test('#72-2b: scroll with a target moves that container and nothing else', async () => {
  const { id, page } = await open('/scroll');
  const at = () => page.evaluate(`[scrollY, ...['modal', 'inner', 'body'].map(i => document.getElementById(i).scrollTop), document.getElementById('body').scrollLeft].map(Math.round)`);
  const modal = '#modal', terms = await refOf(id, 'Accept terms'), plain = await refOf(id, 'Plain');
  const down = await act({ page: id, kind: 'scroll', dy: 2500, ref: terms }); // a control in the dialog
  assert.deepEqual(await at(), [0, 2500, 0, 0, 0]);
  assert.deepEqual(down.scrolled, { dx: 0, dy: 2500 });
  await act({ page: id, kind: 'scroll', dy: -2450, ref: terms });
  assert.deepEqual(await at(), [0, 50, 0, 0, 0]);
  // The nested scroller now fills the middle of the dialog: the wheel goes past it, unless it is the target.
  await act({ page: id, kind: 'scroll', dy: 30, selector: modal });
  assert.deepEqual(await at(), [0, 80, 0, 0, 0]);
  await act({ page: id, kind: 'scroll', dy: 700, selector: '#inner' });
  assert.deepEqual(await at(), [0, 80, 700, 0, 0]);
  // A dialog that does not scroll itself: its body does.
  await act({ page: id, kind: 'scroll', dx: 150, dy: 400, ref: plain });
  assert.deepEqual(await at(), [0, 80, 700, 400, 150]);
  // At its end the target stops; the page behind stays where it is. Repeated scrolling that moves is no loop.
  const end = await act({ page: id, kind: 'scroll', dy: -5000, selector: modal });
  assert.deepEqual(end.scrolled, { dx: 0, dy: -80 });
  assert.deepEqual((await act({ page: id, kind: 'scroll', dy: -600, selector: modal })).scrolled, { dx: 0, dy: 0 });
  // The control itself is soon out of sight; its dialog still is what scrolls.
  for (let i = 0; i < 6; i++) await act({ page: id, kind: 'scroll', dy: 100, ref: terms });
  assert.deepEqual(await at(), [0, 600, 700, 400, 150]);
});

test('#394: each wheel turn waits for the previous picture before choosing where to land', async () => {
  const { id, page } = await open('/scroll');
  const ref = await refOf(id, 'Accept terms');
  // Apply each turn 100 ms late. By then the previous turn may have brought #inner under these coordinates.
  await page.evaluate(`
    let topOfModal = 0;
    window.addEventListener('wheel', e => {
      e.preventDefault();
      const { clientX, clientY, deltaY } = e;
      setTimeout(() => {
        const hit = document.elementFromPoint(clientX, clientY);
        const host = hit.closest('#modal, #inner') || document.scrollingElement;
        if (host.id === 'modal') host.scrollTop = (topOfModal += deltaY);
        else host.scrollTop += deltaY;
      }, 100);
    }, { passive: false });
  `);
  const result = await act({ page: id, kind: 'scroll', dy: 2500, ref });
  assert.deepEqual(await page.evaluate('[scrollY, modal.scrollTop, inner.scrollTop].map(Math.round)'), [0, 2500, 0]);
  assert.deepEqual(result.scrolled, { dx: 0, dy: 2500 });
});

test('#394: a page that keeps or snaps the wheel costs only one wait per burst', async t => {
  for (const snap of [false, true]) {
    const { page } = await open('/scroll');
    await page.evaluate(snap => {
      const modal = document.getElementById('modal')!;
      modal.style.scrollSnapType = 'y mandatory';
      modal.innerHTML = '<div style="height:400px;scroll-snap-align:start"></div>'.repeat(10);
      modal.addEventListener('wheel', event => {
        event.preventDefault();
        // A partial turn lands on a whole row when snapping, and goes nowhere when consumed.
        if (snap) modal.scrollBy({ top: event.deltaY, behavior: 'instant' });
      }, { passive: false });
    }, snap);
    // Count requested sleeps between turns, excluding the usual wait for the final position.
    const wait = t.mock.method(page, 'waitForTimeout'), wheel = page.mouse.wheel.bind(page.mouse);
    const waits: number[] = [];
    t.mock.method(page.mouse, 'wheel', async (x, y) => {
      waits.push(wait.mock.callCount());
      await wheel(x, y);
    });
    const result = await scrollPage(page, { x: 0, y: 900 }, { locator: page.locator('#modal') }, 3000, at => page.mouse.move(at.x, at.y));
    const at = await page.locator('#modal').evaluate(el => Math.round(el.scrollTop));
    assert.deepEqual(result.scrolled, { dx: 0, dy: at });
    assert.equal(snap ? at % 400 : at, 0);
    assert.ok(waits.length >= 3);
    assert.ok(waits[1] > waits[0], 'waits for the first turn');
    assert.equal(new Set(waits.slice(1)).size, 1, 'continues without waiting again');
  }
});

test('#72-2c: a target that handles the wheel itself gets it although nothing around it scrolls', async () => {
  const { id, page } = await open('/fields');
  await page.evaluate(`document.getElementById('pick').addEventListener('wheel', e => { window.wheel = [e.deltaX, e.deltaY]; })`);
  await act({ page: id, kind: 'scroll', dx: -40, dy: 90, selector: '#pick' });
  assert.deepEqual(await page.evaluate('window.wheel'), [-40, 90]);
});

test('#72-3a: offset and position land on the exact point of the target', async () => {
  const { id, page } = await open('/points');
  const host = await refOf(id, 'Host');
  for (const input of [{ ref: host, offset: { x: 411, y: 125 } }, { ref: host, position: { x: 7, y: 3 } }, { selector: '#host', offset: { x: 890, y: 150 } }]) {
    const point = 'offset' in input ? input.offset! : input.position!;
    await act({ page: id, kind: 'click', ...input });
    const hit = await lastClick(page);
    assert.deepEqual([hit?.x, hit?.y], [30 + point.x, 40 + point.y]);
  }
  await act({ page: id, kind: 'hover', ref: host, position: { x: 411, y: 45 } });
  const hover = await lastMove(page);
  assert.deepEqual([hover?.x, hover?.y, hover?.id], [441, 85, 'danger']);
  const batch = await runtime.batch({ page: id, steps: [{ kind: 'click', selector: '#host', position: { x: 12, y: 13 } }] });
  assert.equal(batch.ok, true);
  assert.deepEqual([(await lastClick(page))?.x, (await lastClick(page))?.y], [42, 53]);
  await act({ page: id, kind: 'click', selector: '#tall', offset: { x: 20, y: 2900 } });
  const far = await lastClick(page), top = await page.evaluate(`document.getElementById('tall').getBoundingClientRect().top`) as number;
  assert.deepEqual([far?.on, far?.x], ['tall', 50], 'a point off screen is scrolled to');
  // An event names whole pixels, and at a scale of 1.5 the page stands between two.
  assert.ok(Math.abs(far!.y - top - 2900) <= 1, `${far!.y - top}`);
  await assert.rejects(act({ page: id, kind: 'click', ref: host, offset: { x: 901, y: 5 } }), code('USAGE', /outside the target, which is 900x160/));
  await assert.rejects(act({ page: id, kind: 'fill', selector: '#host', value: 'x', offset: { x: 1, y: 1 } }), code('USAGE', /click and hover/));
});

test('#72-3b: without an offset a click stays within 16 px of the middle and on the element', async () => {
  const { id, page } = await open('/points');
  const host = await refOf(id, 'Host'), wrapped = await refOf(id, 'link text');
  await page.evaluate(`document.getElementById('danger').remove()`);
  for (let i = 0; i < 12; i++) {
    runtime.guards.loopGuard.resetAll();
    await act({ page: id, kind: 'hover', ...(i % 2 ? { ref: host } : { selector: '#host' }) });
    const hit = await lastMove(page);
    assert.ok(Math.abs(hit!.x - 480) <= 17 && Math.abs(hit!.y - 120) <= 17, `${hit!.x}, ${hit!.y}`);
  }
  // The middle of a wrapped link's box is not on the link.
  for (const input of [{ ref: wrapped }, { selector: '#wrapped' }]) {
    await act({ page: id, kind: 'click', ...input });
    assert.equal((await lastClick(page))?.on, 'wrapped');
  }
});

test('#72-3c: exact points go through the safety gate, which judges what is at the point', async () => {
  const asked: ConfirmRequest[] = [];
  let answer: ConfirmDecision['decision'] = 'allow', beforeAnswer = async () => {};
  runtime.setConfirmPort({
    isAvailable: () => true,
    requestConfirm: async req => { asked.push(req); await beforeAnswer(); return { requestId: req.requestId, decision: answer, decidedBy: 'pill' }; },
    cancelConfirm: () => undefined
  });
  config.safety = { ...DEFAULT_SAFETY, mode: 'review' };
  try {
    const { id, page } = await open('/points');
    const host = await refOf(id, 'Host'), danger = { x: 460, y: 50 };
    await act({ page: id, kind: 'click', at: { x: 60, y: 60 } });
    assert.deepEqual([(await lastClick(page))?.x, (await lastClick(page))?.y, (await lastClick(page))?.on], [60, 60, 'host']);
    answer = 'deny';
    for (const input of [{ ref: host, offset: danger }, { selector: '#host', position: danger }, { at: { x: 490, y: 90 } }]) {
      await assert.rejects(act({ page: id, kind: 'click', ...input }), code('CONFIRM_DENIED'));
      assert.match(asked.at(-1)!.summary, /Delete account/);
      const preview = await act({ page: id, kind: 'click', ...input, dryRun: true });
      assert.equal(preview.wouldVerdict, 'confirm');
      assert.equal(preview.target.name, 'Delete account');
    }
    assert.equal((await lastClick(page))?.on, 'host', 'nothing refused was clicked');
    // Approved, but another element took the point while the user was deciding.
    answer = 'allow';
    beforeAnswer = async () => { await page.evaluate(`document.getElementById('danger').textContent = 'Pay now'`); };
    await assert.rejects(act({ page: id, kind: 'click', at: { x: 490, y: 90 } }), code('TARGET_DRIFT'));
    beforeAnswer = async () => {};
    await act({ page: id, kind: 'click', at: { x: 490, y: 90 } });
    assert.equal((await lastClick(page))?.on, 'danger');
    // Off screen the gate can only work out what is at the point; the look after scrolling sees the real one on top.
    const count = asked.length;
    await assert.rejects(act({ page: id, kind: 'click', selector: '#tall', offset: { x: 10, y: 2510 } }), code('TARGET_DRIFT', /Delete late/));
    assert.equal(asked.length, count);
    await act({ page: id, kind: 'click', selector: '#tall', offset: { x: 10, y: 2510 } });
    assert.match(asked.at(-1)!.summary, /Delete late/);
    assert.equal((await lastClick(page))?.on, 'late');
  } finally { config.safety = { ...DEFAULT_SAFETY }; runtime.setConfirmPort(undefined); }
});

test('#72-3d: a point that cannot be assessed is refused', async () => {
  const { id, page } = await open('/points');
  await page.frameLocator('#embed').locator('button').waitFor();
  await assert.rejects(act({ page: id, kind: 'click', at: { x: 60, y: 350 } }), code('USAGE', /embedded <iframe>/));
  await assert.rejects(act({ page: id, kind: 'click', selector: '#embed', offset: { x: 20, y: 20 } }), code('USAGE', /embedded <iframe>/));
  await assert.rejects(act({ page: id, kind: 'click', at: { x: 60, y: 99_000 } }), code('USAGE', /no element at/));
  await assert.rejects(act({ page: id, kind: 'click', at: { x: 60, y: 60 }, selector: '#host' }), code('USAGE', /takes no target/));
  await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;z-index:9"></div>')`);
  await assert.rejects(act({ page: id, kind: 'click', selector: '#host', offset: { x: 60, y: 60 } }), code('TARGET_DRIFT', /occluded|covered/));
  assert.equal(await lastClick(page), undefined);
});

test('#72-3e: unknown act, batch and script arguments raise USAGE; every documented one is accepted', async () => {
  const { id, page } = await open('/points');
  for (const extra of [{ positon: { x: 1, y: 1 } }, { x: 5, y: 5 }, { find: { selector: '#host', label: 'x' } }, { expect: { contains: 'x' } }]) {
    const reply = await tool('act', { page: id, kind: 'click', selector: '#host', ...extra });
    assert.equal(reply.code, 'USAGE', JSON.stringify(reply));
    assert.match(reply.error, /Unknown act argument/);
    const batch = await tool('batch', { page: id, steps: [{ kind: 'click', selector: '#host', ...extra }] });
    assert.equal(batch.code, 'USAGE', JSON.stringify(batch));
  }
  assert.equal((await tool('batch', { page: id, steps: [{ kind: 'click', selector: '#host', dryRun: true }] })).code, 'USAGE');
  assert.equal((await tool('act', { page: id, kind: 'click', selector: '#host', confirmed: true })).code, 'ACTION_DENIED');
  assert.equal(await lastClick(page), undefined, 'nothing was clicked');

  assert.equal((await tool('act', { page: id, kind: 'click', selector: '#host', position: { x: 9, y: 9 }, dryRun: false, expect: { selector: '#host' } })).ok, true);
  assert.deepEqual([(await lastClick(page))?.x, (await lastClick(page))?.y], [39, 49]);
  assert.equal((await tool('act', { page: id, kind: 'scroll', direction: 'down', amount: 3.0 })).ok, true, 'what the CLI sends');
  const dragged = await tool('batch', { page: id, steps: [{ kind: 'scroll', dy: -5000 }, { kind: 'drag', from: { x: 40, y: 50 }, to: { x: 60, y: 60 } }] });
  assert.equal(dragged.ok, true, JSON.stringify(dragged));
});

test('#72-3f: saved scripts keep running: unknown fields are refused when saving and named when an old script runs', async () => {
  const { id, page } = await open('/points');
  const bad = await tool('scripts', { action: 'save', name: 'bad72', steps: [{ kind: 'click', selector: '#host', positon: { x: 1, y: 1 } }] });
  assert.equal(bad.code, 'USAGE', JSON.stringify(bad));
  assert.equal((await tool('scripts', { action: 'save', name: 'good72', steps: [{ kind: 'click', selector: '#host', position: { x: 21, y: 22 } }, { kind: 'scroll', dy: 210 }] })).ok, true);
  const file = join(config.audit.directory, 'declarative-scripts.json');
  const now = new Date().toISOString();
  writeFileSync(file, JSON.stringify({ good72: (await tool('scripts', { action: 'get', name: 'good72' })).script, old72: { name: 'old72', createdAt: now, updatedAt: now, steps: [{ kind: 'scroll', direction: 'up', comment: 'back' }] } }));
  const run = await tool('scripts', { action: 'run', name: 'good72', page: id });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.deepEqual([(await lastClick(page))?.x, (await lastClick(page))?.y], [51, 62]);
  assert.equal(await page.evaluate('scrollY'), 210);
  const old = await tool('scripts', { action: 'run', name: 'old72', page: id });
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.deepEqual(old.ignoredFields, ['step 0: comment']);
  assert.equal(await page.evaluate('scrollY'), 0);
  // A script distilled from the ledger repeats the distance, not the default one.
  await tool('act', { page: id, kind: 'scroll', dy: 123 });
  const steps = (await tool('scripts', { action: 'synthesize' })).steps as Array<Record<string, unknown>>;
  assert.deepEqual(steps.at(-1), { kind: 'scroll', dy: 123 });
});

test('#72-4a: an instant fill has no fixed wait', async t => {
  const { id, page } = await open('/fields');
  let slept = 0, moves = 0;
  const sleep = page.waitForTimeout.bind(page), move = page.mouse.move.bind(page.mouse);
  page.waitForTimeout = ms => { slept += ms; return sleep(ms); };
  page.mouse.move = (...args) => { moves++; return move(...args); };
  const took: number[] = [], roundTrips: number[] = [];
  for (let i = 0; i < 16; i++) {
    const field = `#q${i % 4 + 1}`, started = performance.now();
    assert.equal((await act({ page: id, kind: 'fill', selector: field, value: `value ${i}`, speed: 'instant' })).ok, true);
    const filled = performance.now();
    await page.evaluate('1');
    roundTrips.push(performance.now() - filled);
    took.push(Math.round(filled - started));
    assert.equal(await page.locator(field).inputValue(), `value ${i}`);
  }
  assert.deepEqual([slept, moves], [0, 16], 'no sleeps, and one pointer move per fill');
  const roundTrip = roundTrips.sort((x, y) => x - y)[8];
  t.diagnostic(`instant fill ms: ${took.join(', ')}; browser round trip ${roundTrip.toFixed(1)} ms`);
  // 70 to 95 ms on a computer that has time for it. A whole test suite running beside this one slows every message to the
  // browser, so the limit follows what a message costs now; the old fixed waits (500 ms and more) exceed it anyway.
  assert.ok(Math.min(...took) < Math.max(120, Math.min(400, 60 * roundTrip)), `fastest of ${took.join(', ')} ms`);
  const ref = await refOf(id, 'Name');
  await act({ page: id, kind: 'fill', fields: [{ ref, value: 'Tom' }], speed: 'instant' });
  assert.equal(await page.locator('#named').inputValue(), 'Tom');
});

test('#72-4b: only actions that can open a file picker wait for one, and clicks still hand it over', async () => {
  const { id, page } = await open('/fields');
  const uploads = (runtime as any).s.uploads, waits: string[] = [];
  const watchPicker = uploads.watchPicker;
  // One entry per action that listens for a picker: whether it also waits for a late one.
  uploads.watchPicker = function (target: Page, owner: string) {
    const watch = watchPicker.call(this, target, owner);
    let waited = false;
    return { ready: watch.ready, chooser: (graceMs: number) => { waited = true; return watch.chooser(graceMs); }, stop: (late?: boolean) => { waits.push(`${kind}:${waited}`); watch.stop(late); } };
  };
  const settleMs = config.browser.settleMs;
  config.browser.settleMs = 30;
  let kind = '';
  const run = async (input: Record<string, unknown>) => { kind = String(input.key ?? input.kind); return await act({ page: id, ...input }); };
  try {
    await run({ kind: 'fill', selector: '#q1', value: 'a' });
    await run({ kind: 'type', selector: '#q1', value: 'b' });
    await run({ kind: 'hover', selector: '#q1' });
    await run({ kind: 'paste', selector: '#q1', value: 'c' });
    assert.deepEqual(waits, []);
    await run({ kind: 'press', selector: '#q1', key: 'ArrowLeft' });
    assert.deepEqual(waits, ['ArrowLeft:false']);
    await run({ kind: 'press', selector: '#q1', key: 'Enter' });
    await run({ kind: 'click', selector: '#q1' });
    assert.deepEqual(waits.slice(1), ['Enter:true', 'click:true']);
    config.browser.settleMs = 800; // room for the picker on a busy computer
    for (const input of [{ kind: 'click', selector: '#pick' }, { kind: 'click', text: 'Choose later' }, { kind: 'click', ref: await refOf(id, 'Choose file') }]) {
      const reply = await run(input);
      assert.deepEqual([reply.fileChooserOpen, reply.multiple], [true, true], JSON.stringify(input));
    }
    await page.locator('#pick').focus();
    assert.equal((await run({ kind: 'press', key: 'Enter' })).fileChooserOpen, true);
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'a');
    config.uploads = { maxBytes: 1024, allowedRoots: [dir] };
    await run({ kind: 'click', selector: '#pick' });
    await runtime.upload(id, undefined, [file]);
    assert.equal(await page.evaluate(`document.getElementById('file').files[0].name`), 'a.txt');
  } finally { uploads.watchPicker = watchPicker; config.browser.settleMs = settleMs; }
});
