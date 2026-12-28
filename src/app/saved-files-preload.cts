import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('waymarkFiles', {
  act: (key: number, act: string) => { ipcRenderer.send('waymark-files:act', key, act); },
  hold: (held: boolean) => { ipcRenderer.send('waymark-files:hold', held); },
  reportSize: (height: number) => { ipcRenderer.send('waymark-files:resize', height); },
  onShow: (handler: (data: unknown) => void) => { ipcRenderer.on('waymark-files:show', (_event, data) => handler(data)); }
});
