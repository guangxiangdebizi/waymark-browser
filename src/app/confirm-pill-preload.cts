import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('waymarkConfirm', {
  decide: (payload: { requestId: string; decision: 'allow' | 'deny' | 'deny-takeover' | 'timeout' }) => {
    ipcRenderer.send('waymark-confirm:decide', payload);
  },
  reportSize: (height: number) => {
    ipcRenderer.send('waymark-confirm:resize', { height });
  },
  onShow: (handler: (data: unknown) => void) => {
    ipcRenderer.on('waymark-confirm:show', (_event, data) => handler(data));
  }
});
