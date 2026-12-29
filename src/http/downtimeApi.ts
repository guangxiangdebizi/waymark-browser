import type { Express } from 'express';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { SYSTEM_ACTOR } from '../audit/Actor.js';
import { downtimeText, Presence, type DowntimeReport } from '../core/downtime.js';
import type { ServerHooks } from '../core/ports.js';
import { createTranslator } from '../i18n.js';
import type { ScheduleStore } from '../schedules/store.js';
import type { AppConfig } from '../types.js';

type Store = Pick<ScheduleStore, 'due' | 'get'>;

/**
 * Tells people that their Waymark was gone for a while (#221): when it ended, how long, and which schedules were due in
 * the meantime. The ledger has every gap. A message goes out when nobody closed it, or when the computer was off and
 * a schedule missed its time; who closes Waymark knows that it is closed.
 */
export function attachDowntime(app: Express, { config, runtime, hooks, store, presence = new Presence(config.browser.userDataDir), told }: { config: AppConfig; runtime: Pick<BrowserRuntime, 'audit'>; hooks: Pick<ServerHooks, 'notification' | 'focusWindow'>; store?: Store; presence?: Presence; told?: (gap: DowntimeReport) => void }) {
  let last: DowntimeReport | undefined;
  app.get('/api/downtime', (_req, res) => { res.json({ last: last ?? null }); });
  return {
    begin(now = Date.now()): DowntimeReport | undefined {
      const gap = presence.begin();
      if (!gap) return undefined;
      let missed: string[] = [];
      // To run again matters more than to say what was missed: the store may be busy while Waymark starts.
      try { if (store) missed = store.due(now).map(id => store.get(id).name); } catch { console.warn('What was due meanwhile is not known: the store of the schedules is busy.'); }
      last = { ...gap, missed };
      const worth = gap.cause === 'died' || gap.cause === 'restart' && missed.length > 0;
      runtime.audit.record({ action: 'instance.resumed', actor: SYSTEM_ACTOR, status: gap.cause === 'closed' ? 'info' : 'failure', detail: { ...last, tell: worth } });
      if (worth) {
        const { t } = createTranslator(config.uiLanguage);
        hooks.notification?.(t('Waymark 中断过'), downtimeText(t, last), hooks.focusWindow);
        told?.(last);
      }
      return last;
    },
    close() { presence.end(); }
  };
}
