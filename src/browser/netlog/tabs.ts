import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import type { NetLog } from '../../audit/netlog/netlog.js';

/** The part of RuntimeState that knows which tab shows a DevTools target. */
interface Tabs { readonly pageTargets: Map<number, string>; readonly tabOwnership: Map<number, { taskId?: string }>; readonly audit: AuditLog }

/** To be called when a tab gets its owner and when its target is known, as either may be the later one. */
export function tellOwner(log: NetLog | undefined, { pageTargets, tabOwnership }: Pick<Tabs, 'pageTargets' | 'tabOwnership'>, id: number): void {
  const target = pageTargets.get(id);
  if (log && target && tabOwnership.get(id)?.taskId) for (const tell of log.ownerKnown) tell(target);
}

/** Rows name the tab and the task they belong to, as the ledger does. */
export function followTabs(log: NetLog | undefined, tabs: Tabs): void {
  if (!log) return;
  // The ledger says that answers were kept and how much, never what was in them (#140).
  log.onKept = ({ profile, tab, ...detail }) => { tabs.audit.record({ actor: SYSTEM_ACTOR, action: 'network.kept', status: 'info', profile, ...(tab === undefined ? {} : { pageId: tab }), detail }); };
  log.tabOf = target => {
    for (const [tab, shown] of tabs.pageTargets) if (shown === target) { const task = tabs.tabOwnership.get(tab)?.taskId; return { tab, ...(task ? { task } : {}) }; }
    return undefined;
  };
}
