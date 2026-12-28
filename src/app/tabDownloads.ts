import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DownloadItem, Session } from 'electron';
import { CUT_SHORT, notFinished, type ArrivingFile, type FileSurface, type KeptFile } from '../core/arrivingFile.js';

interface Tabs { get(id: number): { owner: 'agent' | 'user'; opener?: number } | undefined }

/**
 * Files that tabs of the desktop window receive. Electron would open its own "Save as" box for each and hold the file
 * until somebody answers. Here they go to a folder of their own, and the runtime takes them over into the list of
 * downloads. Where a person clicked, the box is right: in a tab of their own, and for what a Waymark page hands out.
 */
export class TabDownloads implements FileSurface {
  private readonly watched = new WeakSet<Session>();
  private listener?: Parameters<FileSurface['onFile']>[0];
  private worked: Parameters<FileSurface['onFile']>[1] = () => true;

  /** `begins`: the window's word to a person that a file came (savedFiles.ts); given the tab it belongs to and the one it was opened in. */
  constructor(private readonly tabs: Tabs, private readonly close: (id: number) => void, private readonly begins?: (tabs: [number, ...number[]]) => (file: KeptFile | undefined) => void) {}

  onFile(...[listener, worked]: Parameters<FileSurface['onFile']>): void { this.listener = listener; this.worked = worked; }

  watch(store: Session): void {
    if (this.watched.has(store)) return;
    this.watched.add(store);
    store.on('will-download', (_event, item, contents) => {
      const id = contents?.id, tab = id === undefined ? undefined : this.tabs.get(id);
      if (!tab || !this.listener) return;
      // A tab opened for the file never showed anything. As in Chrome it goes away, and the file is the opener's.
      const opener = /^(about:blank.*)?$/.test(contents.getURL()) ? tab.opener : undefined, from = opener ?? id!;
      if (tab.owner === 'user' && !this.worked(from)) {
        if (opener !== undefined) item.once('done', () => this.close(id!));
        return;
      }
      this.listener(from, { ...arriving(item), told: this.begins?.([from, id!]) });
      if (opener !== undefined) setImmediate(() => this.close(id!));
    });
  }
}

/** The path has to be set before the event is over, or the box opens. */
function arriving(item: DownloadItem): ArrivingFile {
  const folder = mkdtempSync(join(tmpdir(), 'waymark-file-')), path = join(folder, 'file');
  item.setSavePath(path);
  const done = new Promise<string>((resolve, reject) => {
    item.once('done', (_event, state) => state === 'completed' ? resolve(path) : reject(new Error(state === 'cancelled' ? CUT_SHORT : notFinished('the connection was lost'))));
    // Electron keeps one it could resume for somebody to click on. Nobody will.
    item.on('updated', (_event, state) => { if (state === 'interrupted') item.cancel(); });
  });
  done.catch(() => undefined);
  return {
    name: item.getFilename(), url: item.getURL(), contentType: item.getMimeType() || undefined,
    path: () => done,
    cancel: async () => { item.cancel(); await done.catch(() => undefined); },
    // Of a file that was stopped, the browser still holds the part it had for a moment.
    dispose: () => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  };
}
