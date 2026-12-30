import type { Express, Request } from 'express';
import type { AuditLog } from '../audit/AuditLog.js';
import type { ServerHooks } from '../core/ports.js';
import type { SseHub } from '../tasks/sseHub.js';

/** What a page shows: the console reads it again when an agent, a program, another screen or Waymark itself has changed it. */
export type Shown = 'schedules' | 'automations' | 'accounts' | 'network' | 'sign-ins' | 'settings' | 'skills';

/** By what the ledger calls the act, so that it makes no difference through which door it came. */
const LEDGER: readonly (readonly [RegExp, Shown])[] = [
  [/^schedule\./, 'schedules'], [/^(?:recipe|plaza)\./, 'automations'], [/^profiles?\./, 'accounts'], [/^signin\./, 'sign-ins'], [/^settings\./, 'settings'],
  [/^(?:save_skill|mark_skill_run)$/, 'skills']
];
const changesNetwork = ({ action = 'status', op = 'get' }: { action?: string; op?: string } = {}) => action === 'rules' ? op === 'set' : !['status', 'nodes', 'test'].includes(action);
/** Acts of the console that the ledger has no entry for: that somebody has seen why a schedule failed, and the proxies. */
const UNWRITTEN: readonly (readonly [string, Shown, (req: Request) => boolean])[] = [
  ['/api/schedules/:id/seen', 'schedules', () => true], ['/api/network', 'network', req => changesNetwork(req.body)]
];
/** What is done to many things at once is told once. */
const TOGETHER_MS = 250;

/** Tells every open page what has changed. `hooks` are those to go on with: settings have one of their own. `close` gives the ledger back as it was; what listened to it later has to go first. */
export function tellChanges<T extends ServerHooks>(app: Express, audit: Pick<AuditLog, 'onRecord'>, sse: Pick<SseHub, 'emit'>, hooks: T): { hooks: T; close(): void } {
  const waiting = new Set<Shown>();
  const changed = (of: Shown) => {
    if (waiting.has(of)) return;
    waiting.add(of);
    setTimeout(() => { waiting.delete(of); sse.emit('changed', { of }); }, TOGETHER_MS).unref();
  };
  const before = audit.onRecord;
  const record: NonNullable<typeof before> = event => { before?.(event); const of = LEDGER.find(([acts]) => acts.test(event.action))?.[1]; if (of) changed(of); };
  audit.onRecord = record;
  for (const [path, of, does] of UNWRITTEN) app.post(path, (req, res, next) => { if (does(req)) res.once('finish', () => { if (res.statusCode < 400) changed(of); }); next(); });
  return { hooks: { ...hooks, settingsChanged: () => { hooks.settingsChanged?.(); changed('settings'); } }, close: () => { if (audit.onRecord === record) audit.onRecord = before; } };
}
