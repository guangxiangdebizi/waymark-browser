import { app, dialog, ipcMain, shell as system, WebContentsView, type BaseWindow, type Session, type WebContents } from 'electron';
import { existsSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KeptFile } from '../core/arrivingFile.js';
import { savedFileText } from './windowText.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface Bounds { x: number; y: number; width: number; height: number }

export interface SavedFilesDeps {
  getShell: () => BaseWindow | undefined;
  isWindowShown: () => boolean;
  /** The window a tab was moved to, when it is not in the main one. */
  getPageWindow: (tabId: number) => BaseWindow | undefined;
  getActiveId: () => number;
  getTab: (tabId: number) => { view: WebContentsView } | undefined;
  pageBounds: (tabId: number) => Bounds;
  isOverlayOpen: () => boolean;
  getUiSession: () => Session;
  getLanguage: () => string;
  /** Opens the console's list of downloads at this file. */
  openDownload: (id: string) => void;
}

interface Row { key: number; file: KeptFile; problem?: string }
interface Card { window: BaseWindow; tabId: number; view: WebContentsView; rows: Row[]; height: number; loaded: boolean; /** The pointer or the keyboard is on it. */ held: boolean; /** A "Save as" box is open for it. */ asking: boolean; timer?: NodeJS.Timeout }

/** Long enough to read a name and reach a button. The pointer on it stops the clock. */
const STAYS_MS = 8000;
/** A file that takes longer than this is said to be arriving, so that nobody presses the button again. */
const SLOW_MS = 1500;
/** So many files are named at once; the list has them all. */
const NAMED = 3;
/** `ASIDE` leaves the page its scroll bar. */
const WIDTH = 372, ASIDE = 14, ABOVE = 6;

/** Opens the folder with the file marked in it. The file itself is not opened. */
export const showInFolder = (path: string): void => { system.showItemInFolder(path); };

/**
 * The window says that a file came (#292). In a tab an agent has used it goes to the list of downloads, not through a
 * "Save as" box, and whoever pressed the button there would not know. A small card in the corner of the page names it,
 * with the way to its folder, and goes after some seconds. It is for whoever has the tab before them: a file that an agent fetches in
 * another tab, or while the window is away, says nothing.
 */
export class SavedFiles {
  private readonly cards = new Map<BaseWindow, Card>();
  private keys = 0;

  constructor(private readonly deps: SavedFilesDeps) {
    const cardOf = (sender: WebContents) => [...this.cards.values()].find(({ view }) => view.webContents === sender);
    ipcMain.on('waymark-files:act', (event, key: unknown, act: unknown) => { const card = cardOf(event.sender); if (card) void this.act(card, Number(key), String(act)); });
    ipcMain.on('waymark-files:hold', (event, held: unknown) => { const card = cardOf(event.sender); if (card) { card.held = held === true; this.wait(card); } });
    ipcMain.on('waymark-files:resize', (event, height: unknown) => {
      const card = cardOf(event.sender);
      if (card && typeof height === 'number') { card.height = Math.max(40, Math.round(height)); this.layOut(card); }
    });
  }

  /** A file begins to arrive: `tabs` are the one it belongs to and, first of all for a moment, the one it was opened in. Returns who hears of it. */
  begins(tabs: readonly [number, ...number[]]): (file: KeptFile | undefined) => void {
    const key = ++this.keys, [tabId] = tabs, seen = tabs.some(id => this.onScreen(id));
    let slow: NodeJS.Timeout | undefined;
    return file => {
      clearTimeout(slow);
      if (!file) this.drop(key);
      else if (file.status === 'running') { if (seen) slow = setTimeout(() => this.tell(tabId, { key, file }), SLOW_MS).unref(); }
      else if (seen || this.onScreen(tabId)) this.tell(tabId, { key, file });
    };
  }

  /** The window's layout, the tab in front or what lies over it changed. */
  refresh(): void { for (const card of this.cards.values()) this.layOut(card); }
  dispose(): void { for (const card of [...this.cards.values()]) this.close(card); }

  private onScreen(tabId: number): boolean {
    const own = this.deps.getPageWindow(tabId);
    return own ? !own.isDestroyed() && own.isVisible() && !own.isMinimized() : tabId === this.deps.getActiveId() && this.deps.isWindowShown();
  }

  private tell(tabId: number, row: Row): void {
    const window = this.deps.getPageWindow(tabId) ?? this.deps.getShell();
    if (!window || window.isDestroyed()) return;
    const card = this.cards.get(window) ?? this.open(window, tabId), at = card.rows.findIndex(({ key }) => key === row.key);
    if (at < 0) card.rows.push(row); else card.rows[at] = row;
    this.draw(card);
    this.wait(card);
  }

  private drop(key: number): void {
    for (const card of [...this.cards.values()]) {
      const rows = card.rows.filter(row => row.key !== key);
      if (rows.length === card.rows.length) continue;
      card.rows = rows;
      if (rows.length) this.draw(card); else this.close(card);
    }
  }

  private open(window: BaseWindow, tabId: number): Card {
    // Whoever types in the page goes on typing there.
    const view = new WebContentsView({ webPreferences: { preload: join(__dirname, 'saved-files-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, focusOnNavigation: false, session: this.deps.getUiSession() } });
    const contents = view.webContents, card: Card = { window, tabId, view, rows: [], height: 1, loaded: false, held: false, asking: false };
    this.cards.set(window, card);
    view.setBackgroundColor('#00000000');
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('render-process-gone', () => this.close(card));
    window.once('closed', () => this.close(card));
    // The query keeps the card out of the agents' tab list, like Waymark's other windows (boot.ts pageFilter).
    contents.loadFile(join(__dirname, 'shell', 'saved-files.html'), { query: { 'waymark-window': '1' } }).then(() => { card.loaded = true; this.layOut(card); this.draw(card); }, () => this.close(card));
    return card;
  }

  private draw(card: Card): void {
    if (!card.loaded || this.cards.get(card.window) !== card) return;
    const rows = card.rows.slice(-NAMED);
    card.view.webContents.send('waymark-files:show', { text: savedFileText(this.deps.getLanguage()), more: card.rows.length - rows.length, rows: rows.map(({ key, file, problem }) => ({ key, name: file.name, status: file.status, problem })) });
  }

  private wait(card: Card): void {
    clearTimeout(card.timer);
    if (!card.held && !card.asking) card.timer = setTimeout(() => this.close(card), STAYS_MS).unref();
  }

  private layOut(card: Card): void {
    // Before the page is there, nothing is shown; then first a line of the right width, in which it measures its words.
    if (card.window.isDestroyed() || !card.loaded) return;
    const [width, height] = card.window.getContentSize();
    const area = card.window === this.deps.getShell() ? this.deps.pageBounds(this.deps.getActiveId()) : { x: 0, y: 0, width, height };
    const w = Math.min(WIDTH, area.width), h = Math.min(card.height, area.height), { children } = card.window.contentView;
    // Over the page and over what keeps a hand off it while an agent works.
    if (children.at(-1) !== card.view) card.window.contentView.addChildView(card.view);
    card.view.setBounds({ x: Math.round(area.x + Math.max(w, area.width - ASIDE) - w), y: Math.round(area.y + area.height - h - (h < area.height - ABOVE ? ABOVE : 0)), width: w, height: h });
    card.view.setVisible(!this.deps.isOverlayOpen());
  }

  private close(card: Card): void {
    clearTimeout(card.timer);
    if (this.cards.get(card.window) === card) this.cards.delete(card.window);
    const { webContents: contents } = card.view, focused = contents && !contents.isDestroyed() && contents.isFocused();
    if (!card.window.isDestroyed()) card.window.contentView.removeChildView(card.view);
    if (contents && !contents.isDestroyed()) contents.close();
    // The keyboard goes back to the page.
    if (focused) this.deps.getTab(card.window === this.deps.getShell() ? this.deps.getActiveId() : card.tabId)?.view.webContents.focus();
  }

  private async act(card: Card, key: number, act: string): Promise<void> {
    const row = card.rows.find(item => item.key === key), text = savedFileText(this.deps.getLanguage());
    if (act === 'shut') { this.close(card); return; }
    if (act === 'list') { const file = row?.file ?? card.rows.at(-1)?.file; this.close(card); if (file) this.deps.openDownload(file.id); return; }
    const path = row?.file.status === 'saved' ? row.file.path : undefined;
    if (!row || !path) return;
    if (!existsSync(path)) row.problem = text.gone;
    else if (act === 'folder') { showInFolder(path); this.drop(key); return; }
    else if (act === 'save') {
      card.asking = true;
      this.wait(card);
      const problem = await this.saveAs(card.window, row.file.name, path).catch((error: Error) => text.failed.replace('{0}', error.message));
      card.asking = false;
      if (this.cards.get(card.window) !== card) return;
      if (problem === undefined) { this.drop(key); return; }
      row.problem = problem;
    } else return;
    this.draw(card);
    this.wait(card);
  }

  /** A copy where the person says. The one in the list stays; a copy on Windows keeps its mark of the web. */
  private async saveAs(window: BaseWindow, name: string, path: string): Promise<string | undefined> {
    const { canceled, filePath } = await dialog.showSaveDialog(window, { defaultPath: join(app.getPath('downloads'), name) });
    if (canceled || !filePath) return '';
    await copyFile(path, filePath);
    return undefined;
  }
}
