import type { DeadlineArgs } from './deadline.js';
import type { HelpKind, HelpRequest, TaskClient } from './taskPorts.js';

export interface BrowserWindowInfo {
  id: number;
  kind: 'main' | 'page';
  page?: number;
  focused: boolean;
  /** Not on the desktop: Waymark runs without its window (#338). */
  hidden?: true;
}

export interface WindowRect { x: number; y: number; width: number; height: number }
export interface WindowPort {
  workAreas?(): WindowRect[];
  place?(id: number, bounds: WindowRect): Promise<WindowRect>;
  list(): BrowserWindowInfo[];
  attach(tabId: number, page: number): BrowserWindowInfo;
}

export type WaitKind = 'time' | 'text' | 'noText' | 'selector' | 'url';
export interface WaitSpec extends DeadlineArgs { kind: WaitKind; value: string | number; timeout?: number }

export interface ConsoleHumanHelp {
  id: string;
  taskId: string;
  taskName: string;
  client: TaskClient;
  kind: HelpKind;
  reason: string;
  pageId?: number;
  origin?: string;
  title?: string;
  status: 'pending' | 'claimed' | 'resolved' | 'cancelled';
  createdAt: string;
  resolvedAt?: string;
  note?: string;
}

export interface ServerHooks {
  openWindow?: (kind: 'agents' | 'insights', query?: string) => Promise<boolean> | boolean;
  /** `section`: of the console, which then opens there. */
  focusWindow?: (section?: string) => void;
  /** Whether anybody can see the windows of this process: a service of Windows has some, and no screen shows them. */
  onScreen?: () => Promise<boolean>;
  /** Whether the window is on the desktop now. Undefined: there is none. */
  windowShown?: () => boolean;
  /** Another Waymark of this computer, at `port`, has had the window since `at` (app/sharedWindow.ts). `back`: whose comes again when that one is closed. */
  yieldWindow?: (at: number, port: number) => { back?: number };
  humanHelp?: (request: HelpRequest, tabId?: number) => void;
  notification?: (title: string, body: string, focus?: () => void, page?: number, helpId?: string) => boolean;
  tabOfPage?: (pageId: number) => number | undefined;
  event?: (event: { type: string; data: unknown }) => void;
  settingsChanged?: () => void;
  windows?: WindowPort;
  ready?: () => boolean;
  /** Asks the person for a folder with the system's own dialog; undefined when they chose none. */
  chooseFolder?: () => Promise<string | undefined>;
  /** Shows a file in its folder, in the system's own file manager. Without a window there is nobody to show it to. */
  showFile?: (path: string) => void;
  /** Whoever closes Waymark starts it again: the window is to be there again if it is there now (#338). */
  windowReturns?: () => void;
  /** Close Waymark (#131). */
  quit?: () => void;
}
