import { dialog } from 'electron';
import { writeFileSync } from 'node:fs';

// The app as it is, with every native message box counted. A box still opens as it would, so an unanswered one stays.
const count = { opened: 0, open: 0 };
const save = () => writeFileSync(process.env.WAYMARK_TEST_BOXES, JSON.stringify(count));
const show = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = (...args) => {
  count.opened++; count.open++; save();
  return show(...args).finally(() => { count.open--; save(); });
};
dialog.showMessageBoxSync = () => { count.opened++; save(); return 0; };
save();
await import('../../dist/app/electron-main.js');
