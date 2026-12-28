import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { readDeclaredControls, type DeclaredControls } from '../src/browser/declaredControls.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

const listen = (routes: Record<string, () => string>) => new Promise<{ server: Server; port: number }>(resolve => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="margin:0">${routes[req.url ?? '/']?.() ?? ''}</body></html>`);
  });
  server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }));
});

// Chromium 149 and 159 leave out-of-process frames out of the page session's frame tree, so the flaw needs a browser that
// lists them there (as #85 describes): the read fails in the page's session and works in the frame's own.
test('#85: a frame the page session lists but cannot read is still read through its own session', async () => {
  const node = (type: string, value: string) => ({ ignored: false, role: { type, value } });
  const session = (tree: unknown, ax: Record<string, unknown[]>, canvasIn?: string) => ({
    send: async (method: string, params?: { frameId: string }) => {
      if (method === 'Page.getFrameTree') return { frameTree: tree };
      if (method === 'DOMSnapshot.captureSnapshot') return canvasIn ? { strings: [canvasIn, 'CANVAS'], documents: [{ frameId: 0, nodes: { nodeName: [1] }, layout: { nodeIndex: [0] } }] } : {};
      const nodes = ax[params!.frameId];
      if (!nodes) throw new Error('Frame with the given frameId is not found.');
      return { nodes };
    },
    detach: async () => undefined
  });
  const child = { isDetached: () => false };
  const own = session({ frame: { id: 'M' }, childFrames: [{ frame: { id: 'X' } }] }, { M: [node('internalRole', 'Iframe')] });
  const framed = session({ frame: { id: 'X' } }, { X: [node('role', 'slider')] }, 'X');
  const page = { isClosed: () => false, frames: () => [{}, child], context: () => ({ newCDPSession: async (target: unknown) => target === child ? framed : own }) } as unknown as Page;
  const result = await readDeclaredControls(page) as DeclaredControls;
  assert.deepEqual(result.subdocuments, { controls: { slider: 1 }, focusableWithoutRole: 0, canvas: 1, images: 0, found: 1, read: 1, unreadable: 0 });
});

test('#85: cross-origin out-of-process frames are read through their own session and keep their place in the frame tree', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-85-'));
  const slider = '<canvas id="bg" width="300" height="170"></canvas><div role="slider" tabindex="0" style="width:42px;height:42px"></div>';
  // 127.0.0.1 and localhost are different sites, so the frames below run in a process of their own.
  const inner = await listen({ '/slider-frame': () => slider, '/nested': () => `<button>Go</button><iframe src="/slider-frame" width="320" height="240"></iframe>` });
  const outer = await listen({
    '/direct': () => `<iframe src="http://localhost:${inner.port}/slider-frame" width="360" height="240"></iframe>`,
    '/local': () => '<input type="checkbox">',
    '/holder': () => `<title>安全验证</title><p>请拖动下方滑块完成拼图</p><iframe src="http://localhost:${inner.port}/slider-frame" width="360" height="240"></iframe>`,
    '/challenge': () => '<iframe src="/holder" width="420" height="360"></iframe>',
    '/mixed': () => `<iframe src="/local" width="100" height="60"></iframe><iframe src="http://localhost:${inner.port}/nested" width="360" height="300"></iframe>`
  });
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const broker = new ChallengeBroker(runtime, config, capabilities);
  const read = async (path: string, ready: (page: Awaited<ReturnType<BrowserRuntime['getPage']>>) => Promise<unknown>) => {
    const { id } = await runtime.tabs('new', undefined, `http://127.0.0.1:${outer.port}${path}`) as { id: number };
    const page = await runtime.getPage(id);
    await ready(page);
    const sessions = await Promise.all(page.frames().slice(1).map(frame => page.context().newCDPSession(frame).then(s => s.detach().then(() => true), () => false)));
    assert.ok(sessions.includes(true), `${path}: the fixture frame must be out of process`);
    const result = await readDeclaredControls(page);
    assert.equal(result.available, true, JSON.stringify(result));
    return (result as DeclaredControls).subdocuments;
  };
  try {
    const direct = await read('/direct', page => page.frameLocator('iframe').getByRole('slider').waitFor());
    assert.deepEqual(direct, { controls: { slider: 1 }, focusableWithoutRole: 0, canvas: 1, images: 0, found: 1, read: 1, unreadable: 0 });

    const mixed = await read('/mixed', page => page.frameLocator('iframe >> nth=1').frameLocator('iframe').getByRole('slider').waitFor());
    assert.deepEqual(mixed, { controls: { checkbox: 1, button: 1, slider: 1 }, focusableWithoutRole: 0, canvas: 1, images: 0, found: 3, read: 3, unreadable: 0 });

    // The frame's target used to overtake the events of the frame that holds it, in about every second load: Playwright
    // then put the slider's frame beside the challenge instead of inside it, and the job became "interactive".
    for (let round = 0; round < 10; round++) {
      const { id } = await runtime.tabs('new', undefined, `http://127.0.0.1:${outer.port}/challenge`) as { id: number };
      const page = await runtime.getPage(id);
      await page.frameLocator('iframe').frameLocator('iframe').getByRole('slider').waitFor();
      const frame = page.frames().find(item => item.url().includes('/slider-frame'))!;
      assert.match(frame.parentFrame()!.url(), /\/holder$/, `round ${round}`);
      assert.equal((await broker.onSettled(id))?.kind, 'slider', `round ${round}`);
      await runtime.tabs('close', id);
    }
  } finally {
    await runtime.close();
    inner.server.close();
    outer.server.close();
    try { removeDir(dir); } catch { /* Windows may still hold the closed browser's files */ }
  }
});
