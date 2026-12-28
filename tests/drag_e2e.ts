import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { Frame } from 'playwright-core';
import type { AppConfig, ChallengeJob, RefInfo } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { WaymarkError } from '../src/errors.js';

// Issue #18: act kind "drag" (ref to ref, ref and an offset, two points; refs inside frames too), and a slider drawn
// inside a captcha provider's frame is classified as a slider instead of "interactive". Local fixtures only; the
// pages record the pointer events they receive. No Python needed: the local slider attempt fails without it and hands
// the job to the AI, which is what an agent would then see.
const serve = (route: (path: string) => string) => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(route(new URL(req.url ?? '/', 'http://x').pathname));
  });
  return new Promise<{ server: Server; base: string }>(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fixture port unavailable');
    resolve({ server, base: `http://127.0.0.1:${address.port}` });
  }));
};

// Every page logs where the button went down and came up (and what was under it then), and how many moves it saw held.
const LOG = `<script>
  window.__log = { downs: [], ups: [], moves: 0, held: false };
  document.addEventListener('pointerdown', e => { __log.downs.push({ x: e.clientX, y: e.clientY, id: e.target.id }); __log.held = true; });
  document.addEventListener('pointermove', () => { if (__log.held) __log.moves++; });
  document.addEventListener('pointerup', e => { const under = document.elementFromPoint(e.clientX, e.clientY); __log.ups.push({ x: e.clientX, y: e.clientY, id: under ? under.id : '' }); __log.held = false; });
</script>`;
const BOARD = `<!doctype html><html><head><meta charset="utf-8"><title>Board</title><style>
  body { margin: 0; height: 900px; } button { position: absolute; margin: 0; }
</style></head><body>
  <button id="handle" style="left: 100px; top: 100px; width: 60px; height: 40px">Piece</button>
  <button id="drop" style="left: 400px; top: 300px; width: 80px; height: 40px">Drop here</button>
  <button id="lane" style="left: 600px; top: 100px; width: 60px; height: 40px">Lane</button>
  ${LOG}</body></html>`;
// The document is emptied into the provider's frame (as on smzdm): nothing but the frame.
const FRAMED = (frame: string) => `<!doctype html><html><head><meta charset="utf-8"><title></title></head><body style="margin:0"><iframe src="${frame}" style="border:0; width:400px; height:320px; margin: 40px 0 0 60px"></iframe></body></html>`;
// A slider inside the frame: the drag hint, the picture and a bare div as the grip (no role, no name), with class names
// that do not say "captcha". The snapshot lists the grip only because detection found and marked it.
const SLIDER = `<!doctype html><html><head><meta charset="utf-8"><title>slide</title><style>
  body { margin: 0; font: 14px sans-serif } .tc-drag { position: relative; width: 300px; height: 44px; background: #eee; margin-top: 8px }
  .tc-slider-thumb { position: absolute; left: 0; top: 0; width: 44px; height: 44px; background: #39f; cursor: grab }
</style></head><body>
  <canvas id="bg" width="300" height="170" style="display:block"></canvas>
  <p>拖动下方滑块完成拼图</p>
  <div class="tc-drag"><div id="thumb" class="tc-slider-thumb"></div></div>
  <script>const c = document.getElementById('bg').getContext('2d'); c.fillStyle = '#8ab'; c.fillRect(0, 0, 300, 170); c.fillStyle = '#fff'; c.fillRect(190, 60, 40, 40);</script>
  ${LOG}</body></html>`;

const main = await serve(path => path === '/board' ? BOARD : path === '/framed' ? FRAMED(`${other.base}/captcha/slide.html`) : '<!doctype html><title>Plain</title><p>plain</p>');
const other = await serve(path => path === '/captcha/slide.html' ? SLIDER : '<!doctype html><title>x</title>');

const config: AppConfig = {
  settingsFile: './data/drag-e2e-settings.json', server: { host: '127.0.0.1', port: 9 },
  browser: { executablePath: 'auto', userDataDir: './data/drag-e2e-profile', headless: true, settleMs: 50, readLimit: 10000, systemPasteSettleMs: 20, automationViewport: { width: 1000, height: 700 }, ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 4, maxSteps: 8, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: './data/drag-e2e-audit', captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', ocrPrewarm: 'off', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const capabilities = createLocalCapabilities(config);
const audit = new AuditLog(config.audit.directory);
const runtime = new BrowserRuntime(config, audit, capabilities);
const challenges = new ChallengeBroker(runtime, config, capabilities);
type Log = { downs: Array<{ x: number; y: number; id: string }>; ups: Array<{ x: number; y: number; id: string }>; moves: number };
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) <= 1.5, `${what}: ${a} is not ${b}`);
const refOf = (refs: Record<string, RefInfo>, name: string) => {
  const found = Object.values(refs).find(info => info.name.includes(name));
  assert.ok(found, `no ref named ${name} in ${JSON.stringify(Object.values(refs).map(info => info.name))}`);
  return found;
};

try {
  await runtime.launch();
  const board = (await runtime.tabs('new', undefined, `${main.base}/board`) as { id: number }).id;
  const page = await runtime.getPage(board);
  const log = async () => await page.evaluate('window.__log') as Log;
  const reset = async () => { await page.evaluate('window.__log = { downs: [], ups: [], moves: 0, held: false }'); };
  const snap = await runtime.snapshot(board);
  const piece = refOf(snap.refs, 'Piece').ref, drop = refOf(snap.refs, 'Drop here').ref, lane = refOf(snap.refs, 'Lane').ref;

  // ref to ref: pressed on the piece, let go over the drop target, on a path of many moves.
  const first = await runtime.act({ page: board, kind: 'drag', ref: piece, to: drop }) as { ok: boolean; traceId: string };
  assert.equal(first.ok, true);
  let seen = await log();
  assert.equal(seen.downs.length, 1);
  assert.equal(seen.downs[0].id, 'handle');
  assert.equal(seen.ups.length, 1);
  assert.equal(seen.ups[0].id, 'drop', 'let go over the target');
  assert.ok(seen.moves >= 12, `a human-like path while held (${seen.moves} moves)`);
  const entry = (await audit.get(first.traceId))?.event as { action: string; status: string; target?: { ref?: string; to?: unknown } } | undefined;
  assert.equal(entry?.action, 'drag');
  assert.equal(entry?.status, 'success');
  assert.equal(entry?.target?.to, drop, 'the ledger names both ends');
  console.log(`drag ref->ref: down on #handle, up on #drop, ${seen.moves} moves held`);

  // ref and an offset: straight down by 150 px from where it pressed.
  await reset();
  await runtime.act({ page: board, kind: 'drag', ref: lane, dy: 150 });
  seen = await log();
  assert.equal(seen.downs[0].id, 'lane');
  near(seen.ups[0].x, seen.downs[0].x, 'dx 0');
  near(seen.ups[0].y, seen.downs[0].y + 150, 'dy 150');
  console.log('drag ref+dy: let go 150 px below the press');

  // Two points, in viewport CSS pixels.
  await reset();
  await runtime.act({ page: board, kind: 'drag', from: { x: 130, y: 120 }, to: { x: 330, y: 220 } });
  seen = await log();
  near(seen.downs[0].x, 130, 'from x'); near(seen.downs[0].y, 120, 'from y');
  near(seen.ups[0].x, 330, 'to x'); near(seen.ups[0].y, 220, 'to y');
  console.log('drag from/to points: pressed and let go exactly there');

  // An end off screen is refused before the button goes down.
  await reset();
  const refused = await runtime.act({ page: board, kind: 'drag', ref: piece, dx: 5000 }).then(() => undefined, error => error);
  assert.ok(refused instanceof WaymarkError && refused.code === 'USAGE', String(refused));
  assert.match(refused.message, /outside the visible/);
  assert.equal((await log()).downs.length, 0, 'nothing pressed');
  console.log('drag off screen: USAGE, nothing pressed');

  // #18: a slider inside a captcha provider's frame (other origin) is a slider, tried locally, then handed to the AI.
  const framed = (await runtime.tabs('new', undefined, 'about:blank') as { id: number }).id;
  await runtime.navigateAction(framed, 'url', `${main.base}/framed`);
  const job = challenges.list().find(item => item.pageId === framed) as ChallengeJob | undefined;
  assert.ok(job, 'a job for the framed slider');
  assert.equal(job.kind, 'slider', `classified as a slider (detail: ${job.detail})`);
  assert.equal(job.ocrAttempts, 1, 'the local slider attempt ran');
  assert.equal(job.status, 'ai_recovery_required');
  const framedPage = await runtime.getPage(framed);
  const frame = framedPage.frames().find(item => item.url().includes('/captcha/')) as Frame;
  assert.ok(await frame.locator('[data-agent-challenge-handle]').count(), 'the grip was found and marked inside the frame');
  console.log(`frame slider: kind slider, local attempt ${job.ocrAttempts}, then ${job.status} (${job.detail.slice(0, 80)})`);

  // The agent's way out: snapshot lists the frame's grip, act drag moves it by dx inside the frame.
  await frame.evaluate('window.__log = { downs: [], ups: [], moves: 0, held: false }');
  const framedSnap = await runtime.snapshot(framed);
  const thumb = refOf(framedSnap.refs, '(challenge slider handle)');
  assert.ok(thumb.frame, 'the grip is a ref inside the frame');
  assert.equal(thumb.role, 'slider');
  await runtime.act({ page: framed, kind: 'drag', ref: thumb.ref, dx: 120 });
  const inFrame = await frame.evaluate('window.__log') as Log;
  assert.equal(inFrame.downs.length, 1);
  assert.equal(inFrame.downs[0].id, 'thumb', 'pressed on the grip, in frame coordinates');
  near(inFrame.ups[0].x, inFrame.downs[0].x + 120, 'dx 120 inside the frame');
  near(inFrame.ups[0].y, inFrame.downs[0].y, 'level');
  assert.ok(inFrame.moves >= 12);
  console.log('drag in a frame: grip ref dragged 120 px right');
  console.log('drag e2e passed');
} finally {
  await runtime.close().catch(() => undefined);
  main.server.close();
  other.server.close();
}
