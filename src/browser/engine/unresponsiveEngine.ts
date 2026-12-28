import type { Page } from 'playwright-core';
import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import type { CloseReason } from '../PageRef.js';
import type { UnresponsiveEngine } from './EngineWatch.js';

/** What the runtime knows of its tabs, as far as their end is concerned. */
interface EndedTabs { pages: ReadonlyMap<number, Page>; pendingClose: Map<number, CloseReason>; audit: Pick<AuditLog, 'record'> }

/** A browser is about to be ended because it answers no more (#224): its tabs keep the reason, and the ledger has it. */
export function noteUnresponsive(s: EndedTabs, { profile, engine, context, reason, silentMs }: UnresponsiveEngine): void {
  const pages = [...s.pages].filter(([, page]) => !page.isClosed() && page.context() === context).map(([id]) => id);
  for (const id of pages) if (!s.pendingClose.has(id)) s.pendingClose.set(id, { kind: 'crash', cause: 'browser_unresponsive' });
  s.audit.record({ actor: SYSTEM_ACTOR, action: 'browser.unresponsive', status: 'warning', ...(pages.length === 1 ? { pageId: pages[0] } : {}), detail: { profile, engine, pages, reason, silentMs } });
}
