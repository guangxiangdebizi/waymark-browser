// Issue #418. A slider whose gap is there from the start: the piece lies on the picture that is searched, and was found
// itself. Pictures drawn for this test only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { DdddOcrWorker, type VisionOps } from '../src/capabilities/providers/DdddOcrWorker.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

type Colour = [number, number, number];
interface Picture { width: number; height: number; at(x: number, y: number): Colour }

function png({ width, height, at }: Picture): string {
  const lines = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) lines.set(at(x, y), y * (width * 3 + 1) + 1 + x * 3);
  const chunk = (type: string, data: Buffer) => { const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(lines)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

const WIDTH = 300, HEIGHT = 160, SIZE = 44;
/** Tiles in many colours; the gap is a dark square in them and the piece what was there, both with a light rim. */
const tiles = (x: number, y: number): Colour => { const n = crc32(`${Math.floor(x / 14)} ${Math.floor(y / 14)}`); return [90 + n % 140, 80 + (n >> 8 & 127), 70 + (n >> 16 & 127)]; };
function puzzle(gap: { x: number; y: number }, rest: { x: number; y: number }) {
  const within = (x: number, y: number, box: { x: number; y: number }) => x >= box.x && x < box.x + SIZE && y >= box.y && y < box.y + SIZE;
  const rim = (x: number, y: number) => x < 2 || y < 2 || x >= SIZE - 2 || y >= SIZE - 2;
  const piece: Picture['at'] = (x, y) => rim(x, y) ? [245, 245, 245] : tiles(gap.x + x, gap.y + y);
  const hole: Picture['at'] = (x, y) => rim(x, y) ? [225, 225, 225] : tiles(gap.x + x, gap.y + y).map(part => Math.round(part * 0.5)) as Colour;
  return {
    piece: png({ width: SIZE, height: SIZE, at: piece }),
    background: png({ width: WIDTH, height: HEIGHT, at: (x, y) => within(x, y, rest) ? piece(x - rest.x, y - rest.y) : within(x, y, gap) ? hole(x - gap.x, y - gap.y) : tiles(x, y) })
  };
}

const python = process.env.WAYMARK_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const library = spawnSync(python, ['-c', 'import ddddocr'], { windowsHide: true, timeout: 60_000 }).status === 0;

test('the worker finds the gap and not the piece at rest, and answers with its left edge', { skip: library ? false : 'no ddddocr in this Python', timeout: 120_000 }, async t => {
  const worker = new DdddOcrWorker({ pythonCommand: python, pythonFallback: python, timeoutMs: 60_000, maxImageBytes: 5e6 });
  t.after(() => worker.close());
  for (const [gap, rest] of [[{ x: 171, y: 52 }, { x: 4, y: 52 }], [{ x: 96, y: 20 }, { x: 0, y: 20 }], [{ x: 250, y: 108 }, { x: 8, y: 108 }]]) {
    const { box } = await worker.vision('slide_match', { ...puzzle(gap, rest), rest: { ...rest, w: SIZE, h: SIZE } });
    assert.ok(box && Math.abs(box.x - gap.x) <= 2 && Math.abs(box.y - gap.y) <= 4, `the gap is at ${gap.x}, ${gap.y}, and the answer was ${JSON.stringify(box)}`);
    assert.deepEqual([box.w, box.h], [SIZE, SIZE]);
  }
  const { piece, background } = puzzle({ x: 171, y: 52 }, { x: 4, y: 52 });
  assert.equal((await worker.vision('slide_match', { piece, background, rest: { x: 270, y: 52, w: SIZE, h: SIZE } })).box, null, 'no room beside the piece');
});

test('the drag ends where the gap is, with the piece on the picture from the start', { timeout: 120_000 }, async t => {
  const gap = 187, drawn = puzzle({ x: gap, y: 52 }, { x: -SIZE, y: 0 });
  const track = '<div style="position:relative;width:300px;height:40px;background:#dde"><div class="GRIP" style="position:absolute;left:0;width:40px;height:40px;background:#48f;cursor:grab"></div></div>';
  const pictures = `<div style="position:relative;width:300px;height:160px"><img src="data:image/png;base64,${drawn.background}" width="300" height="160"><img class="p" src="data:image/png;base64,${drawn.piece}" style="position:absolute;left:6px;top:52px"></div>`;
  const painted = `<div style="position:relative;width:300px;height:160px;background:url(data:image/png;base64,${drawn.background})"><div class="p" style="position:absolute;left:6px;top:52px;width:44px;height:44px;background:url(data:image/png;base64,${drawn.piece})"></div></div>`;
  /** Named, as the older sets have it; named by nobody, in a component of its own; and painted by the style sheet (#437). */
  const WAYS: Record<string, string> = {
    '/named': `<div class="captcha-box" id="app"><p>Drag the slider to complete the puzzle</p>${pictures}${track.replace('GRIP', 'g slider-handle')}</div>`,
    '/component': `<div id="app"></div><script>app.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(`<div>${pictures}${track.replace('GRIP', 'g')}</div>`)};</script>`,
    '/painted': `<div id="app"><p>Arrastra la pieza hasta su hueco</p>${painted}${track.replace('GRIP', 'g')}</div>`
  };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
    res.end(`<!doctype html><title>Shop</title><h1>One more step</h1>${WAYS[req.url ?? ''] ?? ''}
      <script>const root = app.shadowRoot ?? app, grip = root.querySelector('.g'), piece = root.querySelector('.p'); let from; window.ends = [];
      grip.onmousedown = event => { from = event.clientX; }; onmousemove = event => { if (from !== undefined) { const by = Math.max(0, event.clientX - from); grip.style.left = by + 'px'; piece.style.left = 6 + by + 'px'; } };
      onmouseup = () => { if (from !== undefined) { from = undefined; ends.push(piece.offsetLeft); document.body.innerHTML = '<h1>Thank you</h1>'; } };</script>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const root = mkdtempSync(join(tmpdir(), 'wm-418-')), config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), settleMs: 60, restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', autoSubmit: true });
  const capabilities = await createCapabilities(config), asked: Array<VisionOps['slide_match']['in']['rest']> = [];
  capabilities.register({
    manifest: { id: 'challenge.ocr.stand-in', version: '1.0.0', kind: 'challenge', runtime: 'node', dataEgress: 'local-only' },
    invoke: async () => ({ text: '' }),
    vision: async (op: keyof VisionOps, payload: unknown) => {
      if (op === 'reveal') return { width: WIDTH, height: HEIGHT, regions: [] };
      if (op !== 'slide_match') return { ready: true };
      // The screen of the account decides how many points of the picture make one of the page: 1 here, 1.5 there.
      const { background, rest } = payload as VisionOps['slide_match']['in'], points = Buffer.from(background, 'base64').readUInt32BE(16) / WIDTH;
      const sized = (box: NonNullable<typeof rest>, by: number) => ({ x: Math.round(box.x * by), y: Math.round(box.y * by), w: Math.round(box.w * by), h: Math.round(box.h * by) });
      asked.push(sized(rest!, 1 / points));
      return { box: sized({ x: gap, y: 52, w: SIZE, h: SIZE }, points) };
    }
  } as never);
  config.capabilities.challengeOcr = 'challenge.ocr.stand-in';
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  t.after(async () => { await runtime.close(); await capabilities.close(); server.closeAllConnections(); server.close(); removeDir(root); });
  const broker = new ChallengeBroker(runtime, config, capabilities);
  for (const way of Object.keys(WAYS)) {
    const { id } = await runtime.tabs('new') as { id: number };
    await runtime.navigateAction(id, 'url', `http://127.0.0.1:${(server.address() as { port: number }).port}${way}`);
    const job = broker.list().find(item => item.pageId === id);
    assert.deepEqual([job?.kind, job?.status], ['slider', 'resolved_unverified'], `${way}: ${job?.detail}`);
    assert.deepEqual(asked.splice(0), [{ x: 6, y: 52, w: SIZE, h: SIZE }], 'where the piece lies is said, so that it is no answer');
    const [end] = await (await runtime.getPage(id)).evaluate('window.ends') as number[];
    assert.ok(Math.abs(end - gap) <= 3, `${way}: the gap is at ${gap}, and the piece was let go at ${end}`);
  }
});
