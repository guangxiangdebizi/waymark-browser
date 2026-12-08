import { contextBridge, ipcRenderer } from 'electron';

const subscribe = (channel: string) => (callback: (value: any) => void) => {
  const listener = (_event: unknown, value: unknown) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

interface Insets { top: number; right: number; bottom: number; left: number }

contextBridge.exposeInMainWorld('agentShell', {
  list: () => ipcRenderer.invoke('tabs:list'),
  newTab: (url?: string) => ipcRenderer.invoke('tabs:new', url),
  activate: (id: number) => ipcRenderer.invoke('tabs:active', id),
  close: (id: number) => ipcRenderer.invoke('tabs:close', id),
  /** 0.9: close several tabs as the user (all failed pages, a whole task group). */
  closeTabs: (ids: number[]) => ipcRenderer.invoke('tabs:closeMany', ids),
  navigate: (id: number, url: string) => ipcRenderer.invoke('tabs:navigate', id, url),
  history: (id: number, action: string) => ipcRenderer.invoke('tabs:history', id, action),
  zoom: (id: number, step: number) => ipcRenderer.invoke('tabs:zoom', id, step),
  tabMenu: (id: number) => ipcRenderer.invoke('tabs:menu', id),
  move: (id: number, beforeId: number | null) => ipcRenderer.invoke('tabs:move', id, beforeId),
  focusOrigin: (origin: string) => ipcRenderer.invoke('tabs:focusOrigin', origin),
  devtools: () => ipcRenderer.invoke('tabs:devtools'),
  getPanel: () => ipcRenderer.invoke('panel:get'),
  setPanel: (open: boolean) => ipcRenderer.invoke('panel:set', open),
  copy: (text: string) => ipcRenderer.invoke('clipboard:write', text),
  apiGet: (path: string) => ipcRenderer.invoke('api:get', path),
  apiPost: (path: string, body?: unknown) => ipcRenderer.invoke('api:post', path, body),
  info: () => ipcRenderer.invoke('app:info'),
  /** Kept for 0.8 callers; 0.9 shows those pages inside the console. */
  openWindow: (kind: string) => ipcRenderer.invoke('window:open', kind),
  /** 0.9: switch to the console tab (/home), opening one if none, at a hash route such as "history/<id>". */
  openConsole: (route?: string) => ipcRenderer.invoke('console:open', route ?? ''),
  /** 0.9: the margins main leaves around the page view, for the takeover bar, ring and capsule (DESIGN 1.3/1.4). */
  setPageInsets: (insets: Insets) => ipcRenderer.invoke('page:insets', insets),
  /** 0.9: lift the page view away for a popover. open=true answers a data URL still of the page (or null). */
  overlay: (open: boolean) => ipcRenderer.invoke('page:overlay', open),
  /** 0.9: the user takes the page over (pauses the task on it, human_takeover) or hands it back. */
  takeover: (tabId: number, on: boolean) => ipcRenderer.invoke('task:takeover', tabId, on),
  onTabs: subscribe('tabs:changed'),
  onPanel: subscribe('panel:changed'),
  /** Commands: focus-address, all-tabs, open-console, focus-help:<id>. */
  onCommand: subscribe('shell:command'),
  /** 0.9: [{ tabId, taskId, acting, locked, takenOver, step? }] whenever an agent starts or ends an action on a tab. */
  onWork: subscribe('shell:work'),
  /** 0.9: the open human-help requests ([HumanHelp & { tabId? }]), pushed when one is created or changes. */
  onHumanHelp: subscribe('shell:human-help'),
  /** 0.9: /api/events relayed by main: { type: 'task' | 'task-removed' | 'help' | 'status' | 'summary' | 'disconnected', data }. */
  onApiEvent: subscribe('api:event')
});
