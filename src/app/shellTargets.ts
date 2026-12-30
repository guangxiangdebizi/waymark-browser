import { webContents, type WebContentsView } from 'electron';
import type { WorkerPorts } from '../browser/engine/targetOwners.js';
import type { SessionProxyManager } from './sessionProxy.js';

interface NativeTab { view: WebContentsView; profile: string }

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
    deviceIdentity(target: string) {
      const contents = lookup(target);
      return contents && sessions.deviceMetrics(contents);
    },
    workers: {
      identity(tab) { const contents = lookup(tab); return contents && sessions.workerIdentity(contents); },
      placeAgain(tab) { const contents = lookup(tab); if (contents) sessions.restorePlace(contents); },
      inUse(tab) { const contents = lookup(tab); if (contents) sessions.personaInUse(contents); }
    } satisfies WorkerPorts,
    async reapplyIdentity(target: string) {
      const contents = lookup(target);
      if (contents) await sessions.reapplyMetrics(contents);
    }
  };
}
