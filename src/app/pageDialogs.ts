import { WebContentsView, ipcMain, type BaseWindow, type Session, type WebContents } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dialogText, permissionNames } from './windowText.js';
import type { PermissionGuardDeps } from './sitePermissions.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { UNATTENDED_ANSWER, type DialogAnswer, type DialogKind, type DialogPlace, type DialogRequest, type DialogSurface } from '../browser/dialogs/dialogTypes.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface Bounds { x: number; y: number; width: number; height: number }

export interface PageDialogDeps {
  getShell: () => BaseWindow | undefined;
  /** The window a tab was moved to, when it is not in the main one. */
  getPageWindow: (tabId: number) => BaseWindow | undefined;
  getTab: (tabId: number) => { owner: 'agent' | 'user'; view: WebContentsView } | undefined;
  getActiveId: () => number;
  pageBounds: (tabId: number) => Bounds;
  isOverlayOpen: () => boolean;
  isWindowShown: () => boolean;
  getUiSession: () => Session;
  getLanguage: () => string;
  getRuntime: () => BrowserRuntime | undefined;
  /** The runtime runs in this process; otherwise whoever drives the window from outside answers its dialogs. */
  inProcess: boolean;
}

type NativeAnswer = (accept: boolean, text: string) => void;
interface NativeDialog { dialogType: 'alert' | 'confirm' | 'prompt'; messageText: string; defaultPromptText: string; frame?: { url: string } }
interface Prompt { tabId: number; view: WebContentsView; window: BaseWindow; request: DialogRequest; height: number; finish: (answer?: DialogAnswer) => void; over?: Promise<unknown> }

const PROMPT_WIDTH = 440;
/** The broker takes a dialog up within milliseconds. A page it cannot hear must not stay blocked for good. */
const UNHEARD_MS = 10_000;
/** After "leave" the same navigation is let through once, if it comes within this time. */
const LEAVE_MS = 15_000;

/**
 * The desktop half of page dialogs (issue #161). Electron would open a native message box for each one, which DevTools
 * can answer but not close: the boxes pile up, dead. Here that box is never made. Electron's request is only held, the
 * broker answers over DevTools, and a person is asked with a prompt drawn inside the window, over their tab alone.
 */
export class PageDialogs implements DialogSurface {
  private readonly held = new Map<number, { answer: NativeAnswer; timer: NodeJS.Timeout }>();
  private readonly prompts = new Map<number, Prompt>();
  private readonly mayLeave = new Map<number, number>();
  /** The address the window itself is opening in a tab, until a page is there. */
  private readonly entered = new Map<number, string>();
  /** Questions that wait until their tab is looked at. */
  private readonly unseen = new Set<() => void>();

  constructor(private readonly deps: PageDialogDeps) {
    const promptOf = (sender: WebContents) => [...this.prompts.values()].find(prompt => prompt.view.webContents === sender);
    ipcMain.on('waymark-dialog:answer', (event, body: Partial<DialogAnswer> | undefined) => {
      promptOf(event.sender)?.finish({ accept: body?.accept === true, ...(typeof body?.text === 'string' ? { text: body.text } : {}), ...(body?.mute === true ? { mute: true } : {}) });
    });
    ipcMain.on('waymark-dialog:resize', (event, height: unknown) => {
      const prompt = promptOf(event.sender);
      if (prompt && typeof height === 'number') { prompt.height = Math.max(100, Math.round(height)); this.layOut(prompt); }
    });
  }

  /** Take a new tab's dialogs over from Electron. */
  attach(tabId: number, contents: WebContents): void {
    // Electron has no public hook that leaves a dialog open for DevTools: disableDialogs answers "no" at once, for the
    // person too. These two internal events are what its own message box is built on (lib/browser/api/web-contents.ts).
    const internal = contents as unknown as NodeJS.EventEmitter;
    if (!internal.listenerCount('-run-dialog')) console.error('Waymark: this Electron version has no -run-dialog event; page dialogs may open native boxes.');
    internal.removeAllListeners('-run-dialog');
    internal.on('-run-dialog', (info: NativeDialog, answer: NativeAnswer) => this.requested(tabId, info, answer));
    internal.on('-cancel-dialogs', () => { this.drop(tabId); this.prompts.get(tabId)?.finish(); });
    contents.on('will-prevent-unload', event => { if (this.leaves(tabId, contents)) event.preventDefault(); });
    contents.on('did-navigate', () => { this.entered.delete(tabId); this.mayLeave.delete(tabId); });
    contents.once('destroyed', () => { this.drop(tabId); this.prompts.get(tabId)?.finish(); this.mayLeave.delete(tabId); this.entered.delete(tabId); });
  }

  /** The window opens an address in a tab (not a link in the page): leaving can be completed after the person agrees. */
  opening(tabId: number, url: string): void { this.entered.set(tabId, url); }

  place(tabId: number): DialogPlace | undefined {
    const held = this.held.get(tabId);
    if (held) clearTimeout(held.timer);
    const tab = this.deps.getTab(tabId);
    return tab && { owner: tab.owner, foreground: this.isForeground(tabId) };
  }

  release(): void {
    for (const [tabId, { answer }] of [...this.held]) { this.drop(tabId); answer(false, ''); }
  }

  ask(tabId: number, request: DialogRequest, signal?: AbortSignal): Promise<DialogAnswer | undefined> {
    const tab = this.deps.getTab(tabId), window = this.deps.getPageWindow(tabId) ?? this.deps.getShell();
    if (!tab || !window || window.isDestroyed() || signal?.aborted) return Promise.resolve(undefined);
    this.prompts.get(tabId)?.finish();
    const asked = new Promise<DialogAnswer | undefined>(resolve => {
      const view = new WebContentsView({ webPreferences: { preload: join(__dirname, 'page-dialog-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, session: this.deps.getUiSession() } });
      const contents = view.webContents;
      const finish = (answer?: DialogAnswer) => {
        if (this.prompts.get(tabId) !== prompt) return;
        this.prompts.delete(tabId);
        signal?.removeEventListener('abort', abort);
        const focused = !contents.isDestroyed() && contents.isFocused();
        if (!window.isDestroyed()) window.contentView.removeChildView(view);
        if (!contents.isDestroyed()) contents.close();
        if (focused && !tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
        resolve(answer);
      };
      const abort = () => finish();
      const prompt: Prompt = { tabId, view, window, request, height: 170, finish };
      this.prompts.set(tabId, prompt);
      signal?.addEventListener('abort', abort, { once: true });
      view.setBackgroundColor('#00000000');
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', event => event.preventDefault());
      contents.on('render-process-gone', () => finish());
      // The query keeps the prompt out of the agents' tab list, like Waymark's other windows (boot.ts pageFilter).
      contents.loadFile(join(__dirname, 'shell', 'page-dialog.html'), { query: { 'waymark-window': '1' } }).then(() => {
        if (this.prompts.get(tabId) !== prompt) return;
        window.contentView.addChildView(view);
        this.layOut(prompt);
        contents.send('waymark-dialog:show', { ...request, lang: this.deps.getLanguage(), text: dialogText(this.deps.getLanguage()) });
        // Typing in the tab goes on in its prompt; focus anywhere else is left where it is. A page could time its wish for
        // something of this computer to the next key, so that one has to be clicked.
        if (!request.wants && tab.view.webContents.isFocused()) contents.focus();
      }, () => finish());
    });
    const prompt = this.prompts.get(tabId);
    if (prompt) prompt.over = asked;
    return asked;
  }

  /**
   * The site of a tab wants something of this computer (sitePermissions.ts). On a person's own tab the question waits until
   * they look at it. Any other tab is asked about while somebody can see it, and no longer than a step of an AI waits for a
   * yes (safety.confirmTimeoutMs). A dialog of the page comes first, and the question again after it.
   */
  readonly permission: PermissionGuardDeps['ask'] = async (tabId, { site, permissions }, known, signal) => {
    const tab = this.deps.getTab(tabId), theirs = tab?.owner === 'user';
    const limit = theirs ? signal : AbortSignal.any([signal, AbortSignal.timeout(this.deps.getRuntime()?.confirmTimeout() ?? 0)]);
    while (tab && this.deps.getTab(tabId) === tab && !limit.aborted) {
      const settled = known();
      if (settled !== undefined) return settled;
      const seen = this.deps.isWindowShown() && this.isForeground(tabId), before = this.prompts.get(tabId);
      if (!seen && !theirs) return undefined;
      if (!seen) await this.lookedAt(limit);
      else if (before) await before.over;
      else {
        const names = permissionNames(this.deps.getLanguage());
        const answer = await this.ask(tabId, { kind: 'confirm', message: '', defaultValue: '', origin: hostOf(site), repeated: false, wants: permissions.map(name => names[name]) }, limit);
        if (answer) return answer.accept;
        if (this.isForeground(tabId) && !this.prompts.has(tabId)) return undefined;
      }
    }
    return undefined;
  };

  /** Resolves when the layout or the tab in front changes. */
  private lookedAt(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => { this.unseen.delete(done); signal.removeEventListener('abort', done); resolve(); };
      this.unseen.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** The window's layout or the tab in front changed: a prompt stays over its tab, and goes when the tab is left. */
  refresh(): void {
    for (const prompt of [...this.prompts.values()]) {
      if (this.isForeground(prompt.tabId)) this.layOut(prompt);
      else prompt.finish();
    }
    for (const done of [...this.unseen]) done();
  }

  private isForeground(tabId: number): boolean {
    return tabId === this.deps.getActiveId() || Boolean(this.deps.getPageWindow(tabId));
  }

  private layOut(prompt: Prompt): void {
    if (prompt.window.isDestroyed()) return;
    const [width, height] = prompt.window.getContentSize();
    const area = this.deps.getPageWindow(prompt.tabId) ? { x: 0, y: 0, width, height } : this.deps.pageBounds(prompt.tabId);
    const w = Math.min(PROMPT_WIDTH, area.width), h = Math.min(prompt.height, area.height);
    prompt.view.setBounds({ x: Math.round(area.x + (area.width - w) / 2), y: area.y, width: w, height: h });
    prompt.view.setVisible(!this.deps.isOverlayOpen());
  }

  private drop(tabId: number): void {
    clearTimeout(this.held.get(tabId)?.timer);
    this.held.delete(tabId);
  }

  private requested(tabId: number, info: NativeDialog, answer: NativeAnswer): void {
    this.drop(tabId);
    const heard = !this.deps.inProcess || Boolean(this.deps.getRuntime()?.isAttached());
    // Answering here what DevTools answered already does nothing: Chromium takes the first answer only.
    const timer = setTimeout(() => { this.held.delete(tabId); answer(false, ''); }, UNHEARD_MS);
    timer.unref();
    this.held.set(tabId, { answer, timer });
    if (!heard) void this.answerAlone(tabId, info, answer);
  }

  /** While the app starts or reconnects nobody hears DevTools: the person's own tab is asked, any other gets the default. */
  private async answerAlone(tabId: number, info: NativeDialog, answer: NativeAnswer): Promise<void> {
    const place = this.place(tabId), kind: DialogKind = info.dialogType;
    const reply = place?.owner === 'user' && place.foreground
      ? await this.ask(tabId, { kind, message: info.messageText, defaultValue: info.defaultPromptText ?? '', origin: hostOf(info.frame?.url), repeated: false }) : undefined;
    this.drop(tabId);
    answer(reply?.accept ?? UNATTENDED_ANSWER[kind], reply?.text ?? '');
  }

  /** A page asks before it is left. Electron wants the answer inside the event, so a person is asked for next time. */
  private leaves(tabId: number, contents: WebContents): boolean {
    const until = this.mayLeave.get(tabId) ?? 0;
    this.mayLeave.delete(tabId);
    if (until > Date.now()) return true;
    const place = this.place(tabId), broker = this.deps.getRuntime()?.dialogs;
    if (!place) return true;
    const verdict = broker ? broker.leaving(tabId, place) : place.owner === 'user' ? 'stay' : 'leave';
    if (verdict !== 'ask') return verdict === 'leave';
    // An address the person entered is known and can be opened after a yes. A link in the page is not: they click again.
    const here = contents.getURL(), target = this.entered.get(tabId);
    this.entered.delete(tabId);
    void this.ask(tabId, { kind: 'beforeunload', message: '', defaultValue: target ?? '', origin: hostOf(here), repeated: false }).then(answer => {
      broker?.left(tabId, answer);
      if (!answer?.accept || contents.isDestroyed()) return;
      this.mayLeave.set(tabId, Date.now() + LEAVE_MS);
      if (target) void contents.loadURL(target).catch(() => undefined);
    });
    return false;
  }
}

function hostOf(url: string | undefined): string { try { return new URL(url ?? '').host; } catch { return ''; } }
