import type { Page } from 'playwright-core';
import { assertAccess, profileVisible } from '../../core/auth/access.js';
import { currentActor, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import type { ArrivingFile, FileSurface } from '../../core/arrivingFile.js';
import { limitMs } from '../../core/deadline.js';
import { downloadDetail, newDownload, type DownloadRecord, type DownloadStore } from '../Downloads.js';
import { holdProfile } from '../hygiene/runHolds.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { message } from '../runtimeHelpers.js';
import { shellIdForTarget } from '../TabEvents.js';
import { askedByWaymark, fileArrives, fileOf } from './downloadNavigation.js';

/** The part of RuntimeState this reads. */
export interface DownloadTabs {
  readonly audit: AuditLog;
  readonly downloads: DownloadStore;
  readonly ids: WeakMap<Page, number>;
  readonly tabOwnership: ReadonlyMap<number, { taskId?: string }>;
  readonly pages: ReadonlyMap<number, Page>;
  readonly dialogs: { pageOfShell(shellId: number): number | undefined };
  readonly driver?: { files?: FileSurface };
  profileOf(pageId: number): Promise<string>;
  targetIdOf(page: Page): Promise<string | undefined>;
}

/** What a reply says of a file the page saved. The list of downloads has the whole record. */
export type DownloadNotice = Pick<DownloadRecord, 'id' | 'name' | 'status' | 'bytes' | 'path' | 'note'>;

interface Entry { record: DownloadRecord; file: ArrivingFile; done: Promise<void>; toldAs?: DownloadRecord['status']; dropped?: boolean }
interface Tab { entries: Entry[]; arriving: number; begun: number; actor?: Actor }

/** How long an action waits for the files it set off: as long as it would for the next page. */
const ARRIVAL_MS = 2000;
/** A tab of the desktop window that has just been opened gets its number a moment later. */
const TAB_MS = 2000;
const RUNNING_NOTE = 'It is still arriving. download {"action": "list"} shows it, and what became of it.';

/** A listener's trouble is not the file's. */
function tell(file: ArrivingFile, record: DownloadRecord | undefined): void { try { file.told?.(record); } catch { /* see above */ } }

/**
 * Files a page saves by itself: a link with `download`, an attachment in a tab or frame, a blob the page has made. The
 * browser writes them under a number into a folder of Playwright's that is emptied when the browser ends, so nobody
 * would find them there. Each is taken over into the downloads folder, with the owner's scanner, and the next reply on
 * the tab says what became of it.
 */
export class PageDownloads {
  private readonly tabs = new Map<number, Tab>();
  private readonly running = new Map<string, Entry>();

  private listening = false;

  constructor(private readonly s: DownloadTabs) {}

  get inProgress(): boolean {
    return this.running.size > 0 || [...this.tabs.values()].some(tab => tab.arriving > 0);
  }

  attach(page: Page): void {
    page.on('download', download => this.receive(page, fileOf(download)));
    if (this.listening) return;
    this.listening = true;
    this.s.driver?.files?.onFile((shell, file) => { void this.ofShell(shell, file).catch(() => undefined); }, shell => {
      const id = this.s.dialogs.pageOfShell(shell);
      return id === undefined || Boolean(this.tabs.get(id)?.actor);
    });
  }

  private async ofShell(shell: number, file: ArrivingFile): Promise<void> {
    let page: Page | undefined;
    for (const end = Date.now() + TAB_MS; !(page = await this.pageOf(shell)) && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));
    if (page) fileArrives(page, file);
    this.receive(page, file);
  }

  /** The runtime knows most tabs of the window by number; one it does not is asked for its DevTools target. */
  private async pageOf(shell: number): Promise<Page | undefined> {
    const known = this.s.pages.get(this.s.dialogs.pageOfShell(shell) ?? 0);
    if (known) return known;
    for (const page of this.s.pages.values()) {
      const target = await this.s.targetIdOf(page).catch(() => undefined);
      if (target && shellIdForTarget(target) === shell) return page;
    }
    return undefined;
  }

  private receive(page: Page | undefined, file: ArrivingFile): void {
    const id = page && this.s.ids.get(page), tab = id === undefined ? undefined : this.tab(id);
    if (tab) tab.arriving++;
    void this.arrived(page, file).catch(() => undefined).finally(() => { if (tab) tab.arriving--; });
  }

  /** From here on the files of this tab belong to the action. `settled` waits until they are here; `any`: whether there are some. */
  during(pageId: number): { settled(ms?: number): Promise<void>; any(): boolean } {
    const tab = this.tab(pageId), before = tab.begun;
    tab.actor = currentActor();
    return {
      any: () => tab.begun !== before,
      settled: async (ms = ARRIVAL_MS) => {
        for (const end = Date.now() + limitMs(ms); (tab.arriving || tab.entries.some(entry => entry.record.status === 'running')) && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
  }

  /** What has become of the files of a tab since the last reply about it. One that is still arriving is named again at its end. */
  notice(pageId: number): { downloads?: DownloadNotice[] } {
    const tab = this.tabs.get(pageId), news = tab?.entries.filter(entry => entry.toldAs !== entry.record.status) ?? [];
    if (!tab || !news.length) return {};
    for (const entry of news) entry.toldAs = entry.record.status;
    tab.entries = tab.entries.filter(entry => entry.record.status === 'running');
    return { downloads: news.map(({ record: { id, name, status, bytes, path, note } }) => ({
      id, name, status, bytes, ...(path ? { path } : {}), ...(status === 'running' ? { note: RUNNING_NOTE } : note ? { note } : {})
    })) };
  }

  /** Everything in the downloads folder and what is on its way there, the newest first; a caller with limits sees the files of its profiles. */
  async list(): Promise<DownloadRecord[]> {
    // One may arrive while the folder is read: it is then in both, or its entry has the final record.
    const running = [...this.running.values()], saved = await this.s.downloads.list(), ids = new Set(saved.map(record => record.id));
    return [...running.map(entry => entry.record).filter(record => !ids.has(record.id)), ...saved].filter(record => profileVisible(record.profile)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** A file belongs to the profile of the tab it came from; one from before profiles were noted, to none. */
  get(id: string): DownloadRecord {
    const record = this.running.get(id)?.record ?? this.s.downloads.get(id), { profile } = record;
    assertAccess(profile === undefined ? { global: true } : { profile }, { download: id });
    return record;
  }

  async read(id: string, offset?: number, length?: number): ReturnType<DownloadStore['read']> {
    if (this.get(id).status === 'running') throw new Error(`Download ${id} is still arriving; ask again when download {"action": "list"} says "saved".`);
    return await this.s.downloads.read(id, offset, length);
  }

  /** Deletes a file, or stops one that is still arriving. */
  async remove(id: string): Promise<{ deleted: string }> {
    this.get(id);
    const entry = this.running.get(id);
    if (!entry) await this.s.downloads.remove(id);
    else {
      entry.dropped = true;
      await entry.file.cancel().catch(() => undefined);
      await entry.done;
    }
    this.s.audit.record({ action: 'download.delete', status: 'success', detail: { id } });
    return { deleted: id };
  }

  forget(pageId: number): void { this.tabs.delete(pageId); }

  private tab(id: number): Tab {
    let tab = this.tabs.get(id);
    if (!tab) this.tabs.set(id, tab = { entries: [], arriving: 0, begun: 0 });
    return tab;
  }

  private async arrived(page: Page | undefined, file: ArrivingFile): Promise<void> {
    // An address Waymark opened that turned out to be a file: the navigation answers for it.
    if (await askedByWaymark(file)) return;
    const pageId = page && this.s.ids.get(page);
    const tab = pageId === undefined ? undefined : this.tab(pageId);
    const profile = pageId === undefined ? undefined : await this.s.profileOf(pageId).catch(() => undefined);
    // Who worked in the tab last, or whose tab it is where nobody has since a restart.
    const taskId = tab?.actor?.taskId ?? (pageId === undefined ? undefined : this.s.tabOwnership.get(pageId)?.taskId);
    const entry: Entry = { file, record: newDownload({ name: file.name, url: file.url, contentType: file.contentType, pageId, profile, taskId }), done: Promise.resolve() };
    this.running.set(entry.record.id, entry);
    this.s.downloads.changed();
    tell(file, entry.record);
    if (tab) { tab.begun++; tab.entries.push(entry); }
    entry.done = this.keep(entry, page?.url() ?? '', tab?.actor);
  }

  private async keep(entry: Entry, referer: string, actor: Actor | undefined): Promise<void> {
    const { file, record: { id, profile, url, pageId } } = entry, start = Date.now(), release = holdProfile(profile ?? DEFAULT_PROFILE, `download ${id}`);
    let kept: DownloadRecord;
    try {
      kept = await this.s.downloads.adopt(entry.record, await file.path(), referer);
    } catch (error) { kept = entry.dropped ? { ...entry.record, status: 'not_saved' } : this.s.downloads.missed(entry.record, message(error)); }
    finally { release(); }
    this.running.delete(id);
    entry.record = kept;
    void file.dispose().catch(() => undefined);
    if (entry.dropped) { tell(file, undefined); this.s.downloads.changed(); return; }
    this.s.audit.record({
      actor: actor ?? SYSTEM_ACTOR, pageId, action: 'download', target: { url }, durationMs: Date.now() - start,
      status: kept.status === 'saved' ? 'success' : kept.status === 'quarantined' ? 'warning' : 'failure', ...(kept.status === 'not_saved' ? { error: kept.note } : {}),
      detail: { ...downloadDetail(kept), startedBy: 'page' }
    });
    tell(file, kept);
  }
}
