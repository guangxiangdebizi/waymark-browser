import type { Download, Page } from 'playwright-core';
import { CUT_SHORT, notFinished, type ArrivingFile } from '../../core/arrivingFile.js';
import { bounded } from '../runtimeHelpers.js';

/** A navigation whose response was a file: the browser kept the page it had and offered a download instead (#84). */
export interface DownloadNavResult {
  outcome: 'download';
  committed: false;
  response: null;
  /** The address the file came from, when the browser said so. */
  url?: string;
  suggestedName?: string;
}

const EVENT_WAIT_MS = 2000;

/** Files that began to arrive while Waymark was opening an address, and whether that address was the file. */
const verdicts = new WeakMap<ArrivingFile, Promise<boolean>>();
const watches = new WeakMap<Page, Set<(file: ArrivingFile) => void>>();
const known = new WeakMap<Download, ArrivingFile>();

/** Playwright's download, always as the same file. */
export function fileOf(download: Download): ArrivingFile {
  let file = known.get(download);
  if (!file) known.set(download, file = {
    name: download.suggestedFilename(), url: download.url(),
    path: async () => {
      const failure = await download.failure();
      if (failure) throw new Error(/^canceled$|has been closed/.test(failure) ? CUT_SHORT : notFinished(failure));
      return await download.path();
    },
    cancel: () => download.cancel(), dispose: () => download.delete()
  });
  return file;
}

/** The desktop window tells of a file of this page, which Playwright does not. */
export function fileArrives(page: Page, file: ArrivingFile): void { for (const tell of watches.get(page) ?? []) tell(file); }

/** Whether this file is the answer to an address Waymark opened. One that the page began meanwhile is not. */
export async function askedByWaymark(file: ArrivingFile): Promise<boolean> {
  // Every listener of the event has to have had it.
  await new Promise<void>(resolve => setImmediate(resolve));
  return await verdicts.get(file) ?? false;
}

/**
 * Tell a navigation that became a download from one that failed. Playwright reports it as "Download is starting" (from
 * Page.navigate's isDownload); a browser too old for that flag only says ERR_ABORTED beside the download event.
 * The browser's own copy is cancelled: files are saved by DownloadStore alone, under the owner's folder, limits and scanner.
 */
export function watchForDownload(page: Page) {
  let seen: ArrivingFile | undefined;
  let arrived = (_file: ArrivingFile) => {};
  const first = new Promise<ArrivingFile>(resolve => { arrived = resolve; });
  const open = new Map<ArrivingFile, (asked: boolean) => void>();
  const tell = (file: ArrivingFile) => {
    verdicts.set(file, new Promise(resolve => { open.set(file, resolve); }));
    seen ??= file;
    arrived(file);
  };
  const onDownload = (download: Download) => tell(fileOf(download)), watching = watches.get(page) ?? new Set();
  watches.set(page, watching.add(tell));
  page.on?.('download', onDownload);
  return {
    async from(error: unknown): Promise<DownloadNavResult | undefined> {
      const text = error instanceof Error ? error.message : String(error);
      if (!text.includes('Download is starting') && !(seen && text.includes('ERR_ABORTED'))) return undefined;
      const file = seen ?? await bounded(first, EVENT_WAIT_MS).catch(() => undefined);
      if (file) open.get(file)?.(true);
      void file?.cancel().catch(() => undefined).then(() => file.dispose()).catch(() => undefined);
      return { outcome: 'download', committed: false, response: null, url: file?.url, suggestedName: file?.name };
    },
    stop: () => { page.off?.('download', onDownload); watching.delete(tell); for (const decide of open.values()) decide(false); }
  };
}
