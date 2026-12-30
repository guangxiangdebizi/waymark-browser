import { ipcRenderer } from 'electron';

// The card holds text of tasks and pages, so it gets no script and no way to this process. What was pressed is read here.
window.addEventListener('DOMContentLoaded', () => {
  document.body.addEventListener('click', event => {
    const pressed = (event.target as Element).closest<HTMLElement>('[data-act]')?.dataset.act ?? 'open';
    ipcRenderer.send(`waymark-toast:${pressed}`);
  });
});
