import type { BaseWindow, BrowserWindow, Input, Session } from 'electron';
import type { ConfirmRequest } from '../core/safetyTypes.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { DesktopConfirmPill } from './confirmPill.js';
import { DoubleEscapeDetector } from './escapeInterrupt.js';
import { DesktopGuideOverlay } from './guideOverlay.js';
import { InputShieldController } from './inputShield.js';
import { PageDialogs, type PageDialogDeps } from './pageDialogs.js';
import { SavedFiles, type SavedFilesDeps } from './savedFiles.js';

export interface SafetySurfaceDeps {
  getShell: () => BrowserWindow | undefined;
  isWindowShown: () => boolean;
  getActiveId: () => number;
  getActiveTabContents: () => Electron.WebContents | undefined;
  pageBounds: (tabId: number) => { x: number; y: number; width: number; height: number };
  inputLocks: Map<number, Map<string, number>>;
  hasOpenHelp: (tabId: number) => boolean;
  isOverlayOpen: () => boolean;
  isLockEnabled: () => boolean;
  getUiSession: () => Session;
  getLanguage: () => string;
  getRuntime: () => BrowserRuntime | undefined;
  getTab: PageDialogDeps['getTab'];
  getPageWindow: (tabId: number) => BaseWindow | undefined;
  inProcess: boolean;
  openDownload: SavedFilesDeps['openDownload'];
  onShortcut: (input: Input) => void;
  onWorkListChange: () => void;
  onConfirmEvent: (active: ConfirmRequest | undefined, count: number) => void;
}

/**
 * Bundles desktop Confirm Pill, Guide Overlay, Input Shield, page dialogs, the card for saved files, and Double-Escape emergency interrupt
 * so desktopMain stays compact and under the 600-line ceiling.
 */
export function createSafetySurface(deps: SafetySurfaceDeps) {
  const esc = new DoubleEscapeDetector();

  const onEscapeKey = (input: Input): boolean => {
    if (!esc.handle(input)) return false;
    confirmPill.cancelAll('esc', 'Double-Escape emergency stop.');
    const rt = deps.getRuntime();
    rt?.setPaused(true);
    rt?.guards.interruptAll('Double-Escape emergency stop.');
    return true;
  };

  const confirmPill = new DesktopConfirmPill({
    getShell: deps.getShell,
    isWindowShown: deps.isWindowShown,
    pageBounds: deps.pageBounds,
    shellTabOfPage: id => deps.getRuntime()?.shellTabOf(id),
    getActiveTabId: deps.getActiveId,
    getUiSession: deps.getUiSession,
    getLanguage: deps.getLanguage,
    onStateChange: (active, count) => { shield.refresh(); deps.onConfirmEvent(active, count); },
    onTakeoverPage: id => { deps.getRuntime()?.setTabTakeover(id, true); deps.onWorkListChange(); }
  });

  const guideOverlay = new DesktopGuideOverlay({
    getShell: deps.getShell,
    isWindowShown: deps.isWindowShown,
    pageBounds: deps.pageBounds,
    shellTabOfPage: id => deps.getRuntime()?.shellTabOf(id),
    getActiveTabId: deps.getActiveId,
    getUiSession: deps.getUiSession
  });

  const shield = new InputShieldController({
    getShell: deps.getShell,
    getActiveId: deps.getActiveId,
    getActiveTabContents: deps.getActiveTabContents,
    pageBounds: deps.pageBounds,
    inputLocks: deps.inputLocks,
    hasOpenHelp: deps.hasOpenHelp,
    hasActiveConfirm: () => confirmPill.hasActive(),
    isOverlayOpen: deps.isOverlayOpen,
    isLockEnabled: deps.isLockEnabled,
    onShortcut: deps.onShortcut,
    onEscapeKey,
    onWorkListChange: deps.onWorkListChange
  });

  const dialogs = new PageDialogs(deps), files = new SavedFiles(deps);

  return {
    dialogs,
    files,
    onEscapeKey,
    mount: () => shield.mount(deps.getUiSession()),
    attachRuntime: (rt: BrowserRuntime) => { rt.guards.confirmSurface = confirmPill; rt.setGuidePort(guideOverlay); },
    refreshShield: () => { shield.refresh(); dialogs.refresh(); files.refresh(); },
    layout: () => { shield.layout(); dialogs.refresh(); files.refresh(); confirmPill.reposition(); guideOverlay.onTabOrLayoutChange(); },
    /** The window is there: what waits for a person can be answered in it. */
    revealed: () => { deps.getRuntime()?.guards.surfaceShown?.(); },
    dispose: () => { files.dispose(); shield.dispose(); confirmPill.dispose(); guideOverlay.dispose(); }
  };
}
