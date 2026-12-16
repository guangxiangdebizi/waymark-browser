import { open, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FileChooser, Locator, Page } from 'playwright-core';
import { usage, WaymarkError } from '../../errors.js';
import type { AppConfig } from '../../types.js';
import { uploadPaths } from './uploadPaths.js';
import type { ResolvedUploadTarget } from './uploadTarget.js';

export const DEFAULT_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
type Pending = { chooser: FileChooser; owner: string; expires: number };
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

export class Uploads {
  private readonly pending = new WeakMap<Page, Pending>();
  private readonly capturing = new WeakSet<Page>();

  forget(page: Page) { this.pending.delete(page); }

  private available(page: Page, owner: string) {
    const entry = this.pending.get(page);
    if (entry && entry.expires <= Date.now()) this.forget(page);
    return entry && entry.expires > Date.now() && entry.owner === owner ? entry.chooser : undefined;
  }

  async intercept<T>(page: Page, owner: string, action: () => Promise<T>, graceMs = 0): Promise<{ value: T; chooser?: FileChooser }> {
    if (this.capturing.has(page)) throw usage('Another upload picker operation is in progress on this tab.');
    this.capturing.add(page);
    let captured: FileChooser | undefined;
    let ready!: () => void;
    const opened = new Promise<void>(resolve => { ready = resolve; });
    const receive = (chooser: FileChooser) => {
      captured = chooser;
      this.pending.set(page, { chooser, owner, expires: Date.now() + 120_000 });
      ready();
    };
    page.on('filechooser', receive);
    try {
      const value = await action();
      if (graceMs && !captured) await Promise.race([opened, sleep(graceMs)]);
      return { value, chooser: captured };
    }
    finally { page.off('filechooser', receive); this.capturing.delete(page); }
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
    timeout: number, guard: () => void, pointerInvoke: (pt: { x: number; y: number }) => Promise<void>
  ): Promise<void> {
    if (this.capturing.has(page)) throw usage('Another upload picker operation is in progress on this tab.');
    try {
      if (resolved.kind === 'input') {
        guard();
        await resolved.frame.locator('input[type="file"]').nth(resolved.index).setInputFiles(paths, { timeout });
        this.forget(page);
        return;
      }
      const { chooser } = await this.intercept(page, owner, () => pointerInvoke({ x: resolved.x, y: resolved.y }), 250);
      if (!chooser) throw usage('Clicking the matched upload target did not open a file chooser, and no <input type="file"> was found inside it.');
      guard();
      if (!chooser.isMultiple() && paths.length > 1) throw usage('This file input accepts only one file.');
      this.forget(page);
      await chooser.setFiles(paths, { timeout });
    } catch (error) {
      this.rethrowSelectionError(error, paths);
    }
  }

  async select(page: Page, owner: string, paths: string[], locator: Locator | undefined, timeout: number, guard: () => void) {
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
        chooser = (await this.intercept(page, owner, async () => {
          const waiting = page.waitForEvent('filechooser', { timeout }).catch(() => undefined);
          await locator.click({ timeout });
          return waiting;
        })).value;
      } else chooser = this.available(page, owner);
      if (!chooser) throw usage('No file chooser is pending. Pass the ref of a file input or upload button.');
      guard();
      if (!chooser.isMultiple() && paths.length > 1) throw usage('This file input accepts only one file.');
      this.forget(page);
      await chooser.setFiles(paths, { timeout });
    } catch (error) {
      this.rethrowSelectionError(error, paths);
    }
  }
}
