import { webContents, type WebContentsView } from 'electron';
import type { SessionProxyManager } from './sessionProxy.js';

interface NativeTab { view: WebContentsView; profile: string; mirrorPageId?: number }

export function shellTargets(tabs: ReadonlyMap<number, NativeTab>, sessions: SessionProxyManager) {
  const lookup = (target: string) => {
    const contents = webContents.fromDevToolsTargetId(target);
    return contents && tabs.has(contents.id) ? contents : undefined;
  };
  return {
    profileOfTarget(target: string) {
      const contents = lookup(target);
      return contents && tabs.get(contents.id)?.profile;
    },
    boundTab(id: number, mirror: (pageId: number, shellId: number) => import('./login/target.js').ExternalTab | undefined) {
      const tab = tabs.get(id);
      if (!tab || tab.view.webContents.isDestroyed()) return;
      if (tab.mirrorPageId !== undefined) {
        const external = mirror(tab.mirrorPageId, id);
        if (external?.profile === tab.profile) return external;
        return;
      }
      const contents = tab.view.webContents;
      if (sessions.profileSession(tab.profile).session === contents.session) return { contents, profile: tab.profile };
    }
  };
}
