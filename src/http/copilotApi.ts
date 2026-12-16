import type express from 'express';
import type { Page } from 'playwright-core';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { dragTo, release } from '../browser/HumanDrag.js';
import { HumanKeyboard } from '../browser/HumanKeyboard.js';
import type { PointerActor, PointerInput } from '../browser/InputActor.js';
import { openHelp, type HumanHelp } from '../tasks/HumanHelp.js';
import { copilotHtml } from '../web/copilot.js';

const ALLOWED_KEYS = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete']);

async function viewportOf(page: Page): Promise<{ width: number; height: number }> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const metrics = await cdp.send('Page.getLayoutMetrics').catch(() => undefined);
    const w = Number(metrics?.cssLayoutViewport?.clientWidth) || page.viewportSize()?.width || 1280;
    const h = Number(metrics?.cssLayoutViewport?.clientHeight) || page.viewportSize()?.height || 860;
    return { width: Math.max(1, w), height: Math.max(1, h) };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function captureJpeg(page: Page): Promise<Buffer> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
    return Buffer.from(shot.data, 'base64');
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function runCopilotAct(page: Page, body: Record<string, unknown>, pointer: PointerActor, keyboard: HumanKeyboard): Promise<void> {
  const vp = await viewportOf(page);
  const clampCoord = (r: unknown, max: number) => Math.round(Math.max(1, Math.min(max - 1, Number(r || 0) * max)));
  const kind = String(body.kind ?? '');
  if (kind === 'click') {
    await pointer.invoke({ page, x: clampCoord(body.rx, vp.width), y: clampCoord(body.ry, vp.height) });
  } else if (kind === 'drag') {
    const from = { x: clampCoord(body.fromRx, vp.width), y: clampCoord(body.fromRy, vp.height) };
    const to = { x: clampCoord(body.toRx, vp.width), y: clampCoord(body.toRy, vp.height) };
    await pointer.move({ page, ...from });
    await page.mouse.down();
    const end = await dragTo(page, from, to);
    await release(page);
    pointer.place?.(page, end);
  } else if (kind === 'type') {
    const text = String(body.text ?? '').slice(0, 500);
    if (text) await keyboard.type(page, text);
    if (body.submit === true) await page.keyboard.press('Enter', { delay: 55 });
  } else if (kind === 'key') {
    const key = String(body.key ?? '');
    if (ALLOWED_KEYS.has(key)) await page.keyboard.press(key, { delay: 45 + Math.floor(Math.random() * 50) });
  } else if (kind === 'wheel') {
    await pointer.move({ page, x: clampCoord(body.rx, vp.width), y: clampCoord(body.ry, vp.height) });
    await page.mouse.wheel(Number(body.deltaX || 0), Number(body.deltaY || 0));
  }
}

export function attachCopilotApi(app: express.Express, config: AppConfig, runtime: BrowserRuntime, help: HumanHelp): void {
  const inflightFrames = new Map<number, Promise<Buffer>>();
  const actionQueues = new Map<number, Promise<void>>();
  const keyboard = new HumanKeyboard({ ...config.browser.typing, typoChance: 0 });
  const pointerOf = () => runtime.capabilities.get<PointerInput, void>(config.capabilities.pointer ?? 'action.pointer.bezier') as unknown as PointerActor;

  app.get('/copilot/:pageId', (req, res) => {
    const pageId = Number(req.params.pageId);
    if (!Number.isInteger(pageId) || pageId <= 0) { res.status(400).send('Invalid pageId'); return; }
    res.type('html').send(copilotHtml(pageId, config.uiLanguage));
  });

  app.get('/api/copilot/:pageId/meta', async (req, res) => {
    const pageId = Number(req.params.pageId);
    try {
      const page = runtime.livePage(pageId);
      const profile = await runtime.profileOf(pageId);
      const taskId = runtime.tabOwnership.get(pageId)?.taskId;
      const pending = help.pending(pageId) ?? (taskId ? help.list().find(item => item.taskId === taskId && openHelp(item)) : undefined);
      const title = await page.title().catch(() => '') || runtime.pageLocation(pageId).title || '';
      res.json({ ok: true, pageId, url: page.url(), title, profile, engine: runtime.externalEngine(page) ?? 'electron', help: pending ?? null });
    } catch (error) {
      res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/copilot/:pageId/frame', async (req, res) => {
    const pageId = Number(req.params.pageId);
    try {
      let pending = inflightFrames.get(pageId);
      if (!pending) {
        pending = captureJpeg(runtime.livePage(pageId)).finally(() => inflightFrames.delete(pageId));
        inflightFrames.set(pageId, pending);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.type('image/jpeg').send(await pending);
    } catch (error) {
      res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/copilot/:pageId/act', async (req, res) => {
    const pageId = Number(req.params.pageId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prev = actionQueues.get(pageId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => runCopilotAct(await runtime.getPage(pageId), body, pointerOf(), keyboard));
    actionQueues.set(pageId, run);
    try { await run; res.json({ ok: true }); }
    catch (error) { res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) }); }
  });
}
