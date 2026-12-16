import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('waymarkLogin', {
  run: (command: unknown) => ipcRenderer.invoke('panel:run', command),
  close: () => ipcRenderer.send('panel:close'),
  onChange: (callback: () => void) => { ipcRenderer.on('panel:change', () => callback()); }
});
