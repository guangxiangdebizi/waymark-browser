import { contextBridge, ipcRenderer } from 'electron';

const subscribe = (channel: string) => (callback: (value: any) => void) => {
  const listener = (_event: unknown, value: unknown) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

interface Insets { top: number; right: number; bottom: number; left: number }

// Read the event in the isolated world, not a provenance flag supplied by renderer code.
const fromInput = () => {
  const event = window.event;
  return event?.isTrusted === true && /^(click|mousedown|mouseup|pointerup|keydown|submit|drop)$/.test(event.type);
};

// The shell's language, read before its scripts run: i18n.cjs finds it as WaymarkCatalog (#122). Only this one language
// is sent; the shell is a file: page, so it cannot fetch it from the server.
contextBridge.exposeInMainWorld('WaymarkCatalog', ipcRenderer.sendSync('i18n:catalog', new URLSearchParams(location.search).get('lang')));

contextBridge.exposeInMainWorld('agentShell', {
  list: () => ipcRenderer.invoke('tabs:list'),
  newTab: (url?: string, profile?: string) => ipcRenderer.invoke('tabs:new', url, profile),
  listProfiles: () => ipcRenderer.invoke('profiles:list'),
  activate: (id: number) => ipcRenderer.invoke('tabs:active', id, fromInput()),
  close: (id: number) => ipcRenderer.invoke('tabs:close', id),
  closeTabs: (ids: number[]) => ipcRenderer.invoke('tabs:closeMany', ids),
  navigate: (id: number, url: string) => ipcRenderer.invoke('tabs:navigate', id, url, fromInput()),
  history: (id: number, action: string) => ipcRenderer.invoke('tabs:history', id, action, fromInput()),
  zoom: (id: number, step: number) => ipcRenderer.invoke('tabs:zoom', id, step),
  tabMenu: (id: number) => ipcRenderer.invoke('tabs:menu', id),
  move: (id: number, beforeId: number | null) => ipcRenderer.invoke('tabs:move', id, beforeId, fromInput()),
  focusOrigin: (origin: string) => ipcRenderer.invoke('tabs:focusOrigin', origin),
  devtools: () => ipcRenderer.invoke('tabs:devtools'),
  getPanel: () => ipcRenderer.invoke('panel:get'),
  setPanel: (open: boolean) => ipcRenderer.invoke('panel:set', open),
  copy: (text: string) => ipcRenderer.invoke('clipboard:write', text),
  apiGet: (path: string) => ipcRenderer.invoke('api:get', path),
  apiPost: (path: string, body?: unknown) => ipcRenderer.invoke('api:post', path, body, fromInput()),
  apiPatch: (path: string, body?: unknown) => ipcRenderer.invoke('api:patch', path, body),
  apiDelete: (path: string) => ipcRenderer.invoke('api:delete', path),
  apiRequest: (method: string, path: string, body?: unknown) => ipcRenderer.invoke('api:request', method, path, body),
  info: () => ipcRenderer.invoke('app:info'),
  quit: () => ipcRenderer.invoke('app:quit'),
  openWindow: (kind: string) => ipcRenderer.invoke('window:open', kind),
  onTabs: subscribe('tabs:changed'),
  onProfiles: subscribe('profiles:changed'),
  onPanel: subscribe('panel:changed'),
  onCommand: subscribe('shell:command'),
  onWork: subscribe('shell:work'),
  onHumanHelp: subscribe('shell:human-help'),
  onInstances: subscribe('instances:changed'),
  onApiEvent: subscribe('api:event'),
  onWindowFocused: subscribe('window:focused'),
  openConsole: (section?: string) => ipcRenderer.invoke('console:open', section),
  humanTakeover: (taskId: string, held: boolean) => ipcRenderer.invoke('task:takeover', taskId, held),
  takeover: (tabId: number, on: boolean) => ipcRenderer.invoke('task:takeover', tabId, on),
  setPageInsets: (insets: Insets) => ipcRenderer.invoke('page:insets', insets),
  overlay: (open: boolean) => ipcRenderer.invoke('page:overlay', open),
  detachTabGroup: (id: number) => ipcRenderer.invoke('task:detachTab', id, fromInput()),
  testNotification: () => ipcRenderer.invoke('notification:test')
});
