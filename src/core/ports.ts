import type { HelpKind, HelpRequest, TaskClient } from './taskPorts.js';

export interface BrowserWindowInfo {
  id: number;
  kind: 'main' | 'page';
  page?: number;
  focused: boolean;
}

export interface WindowPort {
  list(): BrowserWindowInfo[];
  attach(tabId: number, page: number): BrowserWindowInfo;
}

export type WaitKind = 'time' | 'text' | 'noText' | 'selector' | 'url';
export interface WaitSpec { kind: WaitKind; value: string | number; timeout?: number }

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
  loginSettings?: import('./login/Policy.js').LoginSettingsPort;
  openWindow?: (kind: 'agents' | 'insights', query?: string) => Promise<boolean> | boolean;
  focusWindow?: () => void;
  humanHelp?: (request: HelpRequest, tabId?: number) => void;
  notification?: (title: string, body: string, focus?: () => void, page?: number, helpId?: string) => boolean;
  tabOfPage?: (pageId: number) => number | undefined;
  event?: (event: { type: string; data: unknown }) => void;
  settingsChanged?: () => void;
  windows?: WindowPort;
  ready?: () => boolean;
}
