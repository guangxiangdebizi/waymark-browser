import { BrowserWindow, dialog } from 'electron';

/** The system's own folder dialog, over the Waymark window. Undefined when the person chose none. */
export async function chooseFolder(): Promise<string | undefined> {
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0], options = { properties: ['openDirectory' as const, 'createDirectory' as const] };
  const { canceled, filePaths } = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
  return canceled ? undefined : filePaths[0];
}
