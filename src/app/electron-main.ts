import { app, dialog } from 'electron';
import { execFileSync } from 'node:child_process';
import { fstatSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';

/**
 * Where every start of the desktop begins (#245). Everything else is loaded inside `try`, so a file that is missing or
 * cut short ends the same way as a data folder in use or a port that is taken: the reason in the log or on the screen,
 * exit code 1, and no process left. That only holds while this file imports nothing of Waymark or of its packages.
 */
interface StartError extends Error { code?: string; syscall?: string; port?: number; configFile?: string; data?: { holderPid?: number; staleLock?: boolean; silent?: boolean } }
type Say = (key: string, values?: unknown[]) => string;

/**
 * Whether whoever started this reads what it prints: then a line and the exit code are the answer, and a box nobody
 * closes would only keep the process. A terminal counts except on Windows, where a program started from an icon or a
 * .cmd file is handed the console of its parent, which closes at once.
 */
function answeredInWords(env = process.env, platform = process.platform): boolean {
  if (env.WAYMARK_OPENED_BY_HAND === '1') return false; // from the Dock of macOS: what it prints goes to a file, and a person waits
  if (env.WAYMARK_ROLLOUT_BACKGROUND === '1' || env.WAYMARK_LOG_FILE || env.WAYMARK_RUN_ID) return true;
  try { return !fstatSync(2).isCharacterDevice() || (platform !== 'win32' && process.stderr.isTTY); } catch { return false; }
}
const unattended = answeredInWords();
/** Session 0 of Windows holds services and remote shells. It has no screen, so a box there waits for ever. */
function noScreen(): boolean {
  if (process.platform !== 'win32') return false;
  try { return /^"[^"]*","\d+","[^"]*","0"/m.test(execFileSync('tasklist', ['/FI', `PID eq ${process.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'latin1', windowsHide: true, timeout: 5000 })); } catch { return false; }
}
/** The language the settings name, once they are read. */
let chosenLanguage: () => string | undefined = () => undefined;

function explain(error: StartError): { title: string; text: string } {
  let t: Say;
  try {
    t = (createRequire(import.meta.url)('./shell/i18n.cjs') as { create(locale?: string): { t: Say } })
      .create(chosenLanguage() ?? process.env.WAYMARK_LANG ?? app.getPreferredSystemLanguages()[0]).t;
  } catch {
    // Not even the texts are there, which is one more missing file.
    return { title: 'Waymark did not start', text: 'Some of Waymark\'s files are missing or damaged. If they are still being extracted, wait until that is finished and open Waymark again. Otherwise install Waymark again.' };
  }
  const { code = '', data } = error;
  const text = error.syscall === 'listen'
    ? t('端口 {0} 用不了：另一个程序正在用它，也可能是另一个 Waymark。请先关掉那个程序再打开 Waymark，或者在这个文件里换一个端口：{1}', [error.port, error.configFile])
    : data?.holderPid && !data.staleLock
      ? data.silent
        ? t('另一个 Waymark（进程 {0}）占着同一份数据，但一直没有回应，可能还在启动或关闭。请过一会儿再打开；如果一直这样，重启电脑再试。', [data.holderPid])
        : t('另一个 Waymark（进程 {0}）正在用同一份数据。请先关掉它，再打开 Waymark。', [data.holderPid])
      : /MODULE_NOT_FOUND|PACKAGE/.test(code) || error instanceof SyntaxError
        ? t('Waymark 有文件缺失或损坏。如果还在解压，请等解压完成后再打开；否则请重新安装一次 Waymark。')
        : t('请再打开一次。如果还是这样，把这个窗口截图，发给帮你安装 Waymark 的人。');
  return { title: t('Waymark 没有启动成功'), text };
}

let ended = false;
function fail(reason: unknown): void {
  if (ended) return;
  ended = true;
  const error = (reason instanceof Error ? reason : new Error(String(reason))) as StartError;
  // Written at once: the process ends before a stream would have been flushed.
  try { writeSync(2, `Waymark cannot start: ${error.message}\n${error.data || error.syscall === 'listen' ? '' : `${error.stack}\n`}`); } catch { /* nobody listens */ }
  if (!unattended && !noScreen()) {
    const { title, text } = explain(error);
    dialog.showErrorBox(title, `${text}\n\n${error.message.slice(0, 600)}`);
  }
  app.exit(1);
}

let running = false;
// Electron's own answer is a box in English that holds the whole process until somebody closes it, also hours later.
process.on('uncaughtException', error => { if (running) console.error('Waymark: an error that nothing handled:', error); else fail(error); });
try {
  const { claimStart, uiLanguage } = await import('./claim.js');
  chosenLanguage = uiLanguage;
  if (await claimStart({ unattended, fail })) {
    const { started } = await import('./desktopMain.js');
    // Not awaited here: Electron is ready only after this module has run.
    started.then(() => { running = true; }, fail);
  } else {
    ended = true;
    app.exit(0);
  }
} catch (error) { fail(error); }
