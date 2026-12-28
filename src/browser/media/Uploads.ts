import { open, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FileChooser, Locator, Page } from 'playwright-core';
import { callSignal } from '../../core/callSignal.js';
import { usage, WaymarkError } from '../../errors.js';
import type { AppConfig } from '../../types.js';
import { clickControl } from '../input/TouchExecutor.js';
import { focusedFrame } from '../perception/isolatedTarget.js';
import { uploadPaths } from './uploadPaths.js';
import { fileInputAt, type ResolvedUploadTarget } from './uploadTarget.js';

export const DEFAULT_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
/** How long an open picker stays available to its owner. */
const PENDING_MS = 120_000;
/** Shortest wait for a picker once the click has landed, however much of the budget the pointer used. */
const MIN_PICKER_WAIT_MS = 250;
/** Engines let a page open a picker only this long after a user gesture, so an abandoned click is spent by then. */
const GESTURE_MS = 5_000;
/** How long input waits for a page to take pickers over; one that is blocked does not answer. */
const TAKEOVER_MS = 250;
type Pending = { chooser: FileChooser; owner: string; expires: number; told?: boolean };
type UploadFile = { path: string; name: string; bytes: number };

export function redactUploadError(rawMessage: string, paths: string[]): string {
  let text = rawMessage.split('\n')[0] ?? '';
  for (const file of paths) {
    for (const variant of new Set([file, file.replace(/\\/g, '/'), file.replace(/\//g, '\\')])) {
      if (variant) text = text.replaceAll(variant, '<file>');
    }
  }
  text = text.replace(/[A-Za-z]:\\[^\s"'`]+/g, '<path>').replace(/\/(?:home|Users|tmp|var|private|mnt|opt)\/[^\s"'`]+/g, '<path>');
  return text.replace(/\s+/g, ' ').trim().slice(0, 220);
}

export async function validateFiles(files: string[], config: AppConfig): Promise<UploadFile[]> {
  if (!files.length) return [];
  const maxBytes = config.uploads?.maxBytes;
  const limit = maxBytes !== undefined && Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_UPLOAD_BYTES;
  const allowedPath = await uploadPaths(config);
  const checked: UploadFile[] = [];
  let bytes = 0;
  for (const [index, file] of files.entries()) {
    const path = await allowedPath(file, index);
    const name = basename(path);
    let entry: UploadFile;
    try {
      if (!(await stat(path)).isFile()) throw new Error('not a regular file');
      const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error('not a regular file');
        entry = { path, name, bytes: stat.size };
      } finally { await handle.close(); }
    } catch { throw usage(`Upload file ${index + 1} does not exist or is not a readable regular file.`); }
    bytes += entry.bytes;
    if (bytes > limit) throw usage(`The upload exceeds the configured ${limit}-byte total limit (uploads.maxBytes).`);
    checked.push(entry);
  }
  return checked;
}

/**
 * `ready`: from here on a picker is handed over; input that can open one waits for it. `chooser`: the picker that has
 * opened, or opens within the next `graceMs`.
 */
export interface PickerWatch {
  ready: Promise<void>;
  chooser(graceMs: number): Promise<FileChooser | undefined>;
  /** `late`: go on listening for as long as the click still lets the page open one. */
  stop(late?: boolean): void;
}

/**
 * Listening for pickers sends the page an order that nobody waits for. It is carried out in the page's own process, and a
 * key gets there on another way: about one Enter in twenty came first, and its picker was lost (#282). An answer from the
 * page, asked for after the order, comes after it was carried out. A frame can have a process of its own, so the one with
 * the focus is asked.
 */
async function takenOver(page: Page): Promise<void> {
  const answer = focusedFrame(page).then(frame => frame.evaluate('0')).catch(() => undefined);
  await Promise.race([answer, sleep(TAKEOVER_MS, undefined, { ref: false })]);
}

export class Uploads {
  private readonly pending = new WeakMap<Page, Pending>();
  private readonly capturing = new WeakSet<Page>();
  /** Until when the click of an upload that was given up on can still open its picker. That picker belongs to nobody. */
  private readonly abandoned = new WeakMap<Page, number>();
  /** Pages whose last click may still open a picker, after a request or once a dialog has been drawn. */
  private readonly late = new WeakMap<Page, { opened: Promise<void>; until: number; end(): void }>();

  forget(page: Page) { this.pending.delete(page); }
  /** Whether a file picker of this page is open or about to be. */
  waiting(page: Page): boolean { return this.capturing.has(page) || (this.pending.get(page)?.expires ?? 0) > Date.now(); }

  private available(page: Page, owner: string) {
    const entry = this.pending.get(page);
    if (entry && entry.expires <= Date.now()) this.forget(page);
    return entry && entry.expires > Date.now() && entry.owner === owner ? entry.chooser : undefined;
  }

  /** A picker that opened after the reply to its click, once. `upload` without a target completes it. */
  notice(page: Page, owner: string): { fileChooserOpen?: true; multiple?: boolean } {
    const entry = this.pending.get(page);
    if (!entry || entry.told || !this.available(page, owner)) return {};
    entry.told = true;
    return { fileChooserOpen: true, multiple: entry.chooser.isMultiple() };
  }

  async intercept<T>(page: Page, owner: string, action: () => Promise<T>, graceMs = 0): Promise<{ value: T; chooser?: FileChooser }> {
    const watch = this.watchPicker(page, owner);
    try { await watch.ready; return { value: await action(), chooser: await watch.chooser(graceMs) }; }
    finally { watch.stop(); }
  }

  /**
   * From now until stop() the browser hands a file picker over instead of showing it. One that comes later would open as
   * a box of the system's in a window nobody sits at: it holds up the page and keeps the browser from closing.
   */
  watchPicker(page: Page, owner: string): PickerWatch {
    if (this.capturing.has(page)) throw usage('Another upload picker operation is in progress on this tab.');
    this.late.get(page)?.end();
    this.capturing.add(page);
    let captured: FileChooser | undefined;
    let arrived!: () => void;
    const opened = new Promise<void>(resolve => { arrived = resolve; });
    const receive = (chooser: FileChooser) => {
      if (this.isLate(page)) return;
      captured = chooser;
      this.pending.set(page, { chooser, owner, expires: Date.now() + PENDING_MS });
      arrived();
    };
    page.on('filechooser', receive);
    let timer: NodeJS.Timeout | undefined;
    const end = () => { clearTimeout(timer); page.off('filechooser', receive); if (this.late.get(page)?.end === end) this.late.delete(page); };
    return {
      ready: takenOver(page),
      chooser: async graceMs => { if (graceMs > 0 && !captured) await Promise.race([opened, sleep(graceMs)]); return captured; },
      stop: (late = false) => {
        this.capturing.delete(page);
        if (!late || captured || page.isClosed()) return end();
        timer = setTimeout(end, GESTURE_MS);
        timer.unref();
        this.late.set(page, { opened, until: Date.now() + GESTURE_MS, end });
      }
    };
  }

  /** Whether a picker that opens now may come from an abandoned click; that one is let go. */
  private isLate(page: Page): boolean {
    const late = (this.abandoned.get(page) ?? 0) > Date.now();
    this.abandoned.delete(page);
    return late;
  }

  /** Waits out an abandoned click, so that its picker cannot be taken for the one the next click opens. */
  private async letLatePickerPass(page: Page, guard: () => void): Promise<void> {
    const pass = () => { this.abandoned.delete(page); };
    page.on('filechooser', pass);
    try {
      while ((this.abandoned.get(page) ?? 0) > Date.now() && !page.isClosed()) { guard(); await sleep(50); }
    } finally { page.off('filechooser', pass); this.abandoned.delete(page); }
  }

  /**
   * Clicks once and waits for the picker that click opens, until the request's budget is spent, the call is
   * cancelled, the tab closes or `guard` says the caller lost the tab. A picker that comes later is nobody's.
   */
  private async openPicker(page: Page, timeout: number, startedAt: number, guard: () => void, click: () => Promise<unknown>): Promise<FileChooser> {
    this.forget(page);
    this.late.get(page)?.end();
    this.capturing.add(page);
    const signal = callSignal(), timers: NodeJS.Timeout[] = [];
    let settle!: { resolve(chooser: FileChooser): void; reject(error: unknown): void };
    const opened = new Promise<FileChooser>((resolve, reject) => { settle = { resolve, reject }; });
    opened.catch(() => undefined);
    let received = false, clickedAt: number | undefined;
    const receive = (chooser: FileChooser) => { received = true; settle.resolve(chooser); };
    const gone = () => settle.reject(new Error('The tab has been closed'));
    const check = () => { try { guard(); signal?.throwIfAborted(); } catch (error) { settle.reject(error); } };
    try {
      const drainedFrom = Date.now();
      await this.letLatePickerPass(page, guard);
      const deadline = startedAt + timeout + (Date.now() - drainedFrom);
      page.on('filechooser', receive).on('close', gone).on('crash', gone);
      signal?.addEventListener('abort', check, { once: true });
      timers.push(setInterval(check, 100));
      await takenOver(page);
      guard();
      clickedAt = Date.now();
      await click();
      clickedAt = Date.now();
      const wait = Math.max(MIN_PICKER_WAIT_MS, deadline - clickedAt);
      timers.push(setTimeout(() => settle.reject(usage(`Clicking the upload target did not open a file chooser within ${timeout} ms, and it is not an <input type="file"> itself. Pass a file input or the button that opens the picker.`)), wait));
      return await opened;
    } catch (error) {
      if (clickedAt !== undefined && !received) this.abandoned.set(page, clickedAt + GESTURE_MS);
      throw error;
    } finally {
      for (const timer of timers) clearInterval(timer);
      signal?.removeEventListener('abort', check);
      page.off('filechooser', receive).off('close', gone).off('crash', gone);
      this.capturing.delete(page);
    }
  }

  private async hand(page: Page, owner: string, chooser: FileChooser, paths: string[], timeout: number, guard: () => void): Promise<void> {
    guard();
    if (!chooser.isMultiple() && paths.length > 1) {
      // The picker is open: the caller can still complete it with one file.
      this.pending.set(page, { chooser, owner, expires: Date.now() + PENDING_MS });
      throw usage('This file input accepts only one file.');
    }
    this.forget(page);
    await chooser.setFiles(paths, { timeout });
  }

  private rethrowSelectionError(error: unknown, paths: string[]): never {
    if (error instanceof WaymarkError) throw error;
    // Playwright errors can include the caller's absolute local paths.
    if ((error as Error)?.name === 'TimeoutError') throw new WaymarkError('TIMEOUT', 'The file picker did not become ready.');
    const message = error instanceof Error ? error.message : '';
    if (/not co-located|Cannot transfer files|buffer larger/i.test(message)) throw usage('The browser transport cannot transfer a file this large.');
    if (/detached|not attached|has been closed/i.test(message)) throw usage('The file input or tab went away. Take a new snapshot.');
    if (/multiple|single file/i.test(message)) throw usage('This file input accepts only one file.');
    if (/not an input|not a file input/i.test(message)) throw usage('The selected element is not a file input.');
    if (/accept|mime|file type/i.test(message)) throw usage('This file input rejected the selected file type.');
    const detail = redactUploadError(message, paths);
    throw usage(`File selection failed (${detail || 'unknown error'}). Check that the tab and file picker are still available.`);
  }

  async selectResolved(
    page: Page, owner: string, paths: string[], resolved: ResolvedUploadTarget,
    timeout: number, guard: () => void, pointerInvoke: (pt: { x: number; y: number }) => Promise<void>, startedAt = Date.now()
  ): Promise<void> {
    if (this.capturing.has(page)) throw usage('Another upload picker operation is in progress on this tab.');
    try {
      if (resolved.kind === 'input') {
        guard();
        const input = await fileInputAt(resolved.frame, resolved.index);
        try { await input.setInputFiles(paths, { timeout }); } finally { await input.dispose().catch(() => undefined); }
        this.forget(page);
        return;
      }
      const chooser = await this.openPicker(page, timeout, startedAt, guard, () => pointerInvoke({ x: resolved.x, y: resolved.y }));
      await this.hand(page, owner, chooser, paths, timeout, guard);
    } catch (error) {
      this.rethrowSelectionError(error, paths);
    }
  }

  async select(page: Page, owner: string, paths: string[], locator: Locator | undefined, timeout: number, guard: () => void, startedAt = Date.now()) {
    if (this.capturing.has(page)) throw usage('Another upload picker operation is in progress on this tab.');
    let chooser: FileChooser | undefined;
    try {
      if (locator) {
        const isFile = await locator.evaluate(el => el instanceof HTMLInputElement && el.type === 'file', undefined, { timeout });
        guard();
        if (isFile) {
          await locator.setInputFiles(paths, { timeout });
          this.forget(page);
          return;
        }
        chooser = await this.openPicker(page, timeout, startedAt, guard, () => clickControl(locator, { timeout }));
      } else {
        const late = this.late.get(page);
        if (late && !this.available(page, owner)) await Promise.race([late.opened, sleep(Math.max(0, late.until - Date.now()), undefined, { signal: callSignal() })]);
        guard();
        chooser = this.available(page, owner);
      }
      if (!chooser) throw usage('No file chooser is pending. Pass the ref of a file input or upload button.');
      await this.hand(page, owner, chooser, paths, timeout, guard);
    } catch (error) {
      this.rethrowSelectionError(error, paths);
    }
  }
}
