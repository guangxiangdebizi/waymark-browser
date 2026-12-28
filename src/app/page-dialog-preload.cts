import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('waymarkDialog', {
  answer: (payload: { accept: boolean; text?: string; mute?: boolean }) => { ipcRenderer.send('waymark-dialog:answer', payload); },
  reportSize: (height: number) => { ipcRenderer.send('waymark-dialog:resize', height); },
  onShow: (handler: (data: unknown) => void) => { ipcRenderer.on('waymark-dialog:show', (_event, data) => handler(data)); }
});
