import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserWindow, powerMonitor, webContents } from 'electron';
import type { PdfOptions } from '../browser/media/Pdf.js';

function cdpCapture(userDataDir: string, targetId: string, params: Record<string, unknown>, timeoutMs = 4000): Promise<string> {
  const [port] = readFileSync(join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
  const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
  const clean = () => { try { socket.close(); } catch { /* ignore */ } };
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      clean();
      reject(new Error('DevTools capture timed out'));
    }, timeoutMs);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params }));
    socket.onerror = () => { clearTimeout(timer); clean(); reject(new Error('The tab\'s DevTools endpoint did not answer')); };
    socket.onmessage = event => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: { data: string }; error?: { message: string } };
      if (message.id !== 1) return;
      clearTimeout(timer);
      clean();
      if (message.result) resolve(message.result.data);
      else reject(new Error(message.error?.message ?? 'The screenshot failed'));
    };
  });
}

/** Through the DevTools client that holds the tab's identity (personaApplier.ts), so the tab keeps its screen (#178). Undefined: the tab has none. */
export async function captureOwned(targetId: string, params: Record<string, unknown>): Promise<string | undefined> {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (!contents || contents.isDestroyed() || !contents.debugger.isAttached()) return undefined;
  return ((await contents.debugger.sendCommand('Page.captureScreenshot', params)) as { data: string }).data;
}

/** Screenshot of an Electron shell tab, preferring stayHidden native capture when visible/cached and falling back to CDP. */
export async function captureTab(userDataDir: string, targetId: string, params: Record<string, unknown>): Promise<string> {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (!contents || contents.isDestroyed()) {
    throw new Error('This target is not an Electron shell tab.');
  }
  if (!params.captureBeyondViewport && !params.clip) {
    try {
      const img = await Promise.race([
        contents.capturePage(undefined, { stayHidden: true }),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 1500))
      ]);
      if (img && !img.isEmpty()) {
        const format = params.format === 'jpeg' ? 'jpeg' : 'png';
        return format === 'jpeg'
          ? img.toJPEG(Math.max(10, Math.min(100, Number(params.quality ?? 80)))).toString('base64')
          : img.toPNG().toString('base64');
      }
    } catch { /* fall through to DevTools capture */ }
  }
  try { return await captureOwned(targetId, params) ?? await cdpCapture(userDataDir, targetId, params); }
  catch (error) {
    if (contents.isDestroyed()) throw new Error('The tab closed during capture.');
    const window = BrowserWindow.fromWebContents(contents);
    const state = powerMonitor.getSystemIdleState(1) === 'locked' ? 'screen locked'
      : window?.isMinimized() ? 'window minimized'
      : window && !window.isVisible() ? 'window hidden' : 'desktop';
    throw new Error(`Screenshot failed (${state}): ${(error as Error).message}. snapshot and read remain available.`);
  }
}

export async function printTabPdf(targetId: string, options: PdfOptions, hasTab: (id: number) => boolean): Promise<Buffer> {
  const contents = webContents.fromDevToolsTargetId(targetId);
  if (!contents || !hasTab(contents.id)) throw new Error('This target is not a browser tab.');
  return await contents.printToPDF({
    pageSize: options.pageSize ?? 'A4',
    landscape: options.landscape,
    printBackground: options.printBackground ?? true
  });
}
