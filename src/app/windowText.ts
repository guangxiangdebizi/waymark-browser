import type { SitePermission } from '../core/sitePermissions.js';
import { createTranslator, languageCodes } from '../i18n.js';

// The words of Waymark's small windows (the confirmation pill and a page's dialogs), in the shell's language (#122).
// Those pages load no catalog: the main process sends what they show. {0} stays for the page to fill in.

/** The confirmation pill (confirm-pill.js). */
export function pillText(language?: string) {
  const { t, locale, dir } = createTranslator(language);
  return {
    locale, dir, title: t('确认 AI 高危操作'), deny: t('拒绝 (Esc)'), takeover: t('拒绝并接管'), allow: t('允许一次'),
    paused: t('已悬停暂停倒计时'), secs: t('{0}s 后自动拒绝'),
    text: t('内容'), file: t('文件'), account: t('账号'), hidden: t('内容已隐藏'), chars: t('{0} 字')
  };
}

/** A page's alert, confirm, prompt or leave dialog (page-dialog.js). `says` names the page's host as {0}. */
export function dialogText(language?: string) {
  const { t, locale, dir } = createTranslator(language);
  return {
    locale, dir, says: t('{0} 显示'), saysPage: t('此网页显示'), ok: t('确定'), cancel: t('取消'), mute: t('不再允许此网页弹出对话框'),
    leaveTitle: t('要离开此网站吗？'), leaveText: t('你所做的更改可能未保存。'), leaveAgain: t('你所做的更改可能未保存。允许离开后，请再次点击刚才的链接。'),
    leave: t('离开'), allowLeave: t('允许离开'), stay: t('留下'), wants: t('{0} 想使用'), allow: t('允许'), refuse: t('不允许')
  };
}

/** What a site can ask for, as the question on its tab names it. The console has the same words (console-accounts.js). */
export function permissionNames(language?: string): Record<SitePermission, string> {
  const { t } = createTranslator(language);
  return {
    camera: t('摄像头'), microphone: t('麦克风'), location: t('你的位置'), notifications: t('桌面通知'), clipboard: t('剪贴板里的内容'), midi: t('MIDI 设备'),
    screens: t('所有显示器和窗口位置'), presence: t('你是否在电脑前'), network: t('本地网络里的设备'), files: t('修改你为它打开的文件')
  };
}

/** The card that says a file came (saved-files.js). The four sentences name the file as {0}. */
export function savedFileText(language?: string) {
  const { t, locale, dir } = createTranslator(language);
  return {
    locale, dir, saved: t('{0} 已保存'), running: t('正在接收 {0}'), quarantined: t('{0} 没通过安全扫描，已隔离'), not_saved: t('{0} 没收完'),
    folder: t('在文件夹中显示'), save: t('另存为…'), list: t('查看下载'), more: t('还有 {0} 个'), shut: t('知道了，收起'), gone: t('文件已经不在原来的位置了。'), failed: t('没有存成：{0}')
  };
}

/** The co-pilot view's own title, before the mirrored page's title replaces it, in any language (src/web/copilot.ts). */
export function isCoPilotTitle(title: string, pageId: number): boolean {
  return languageCodes.some(code => createTranslator(code).t('协同视图 · 标签页 {0}', [pageId]) === title);
}
