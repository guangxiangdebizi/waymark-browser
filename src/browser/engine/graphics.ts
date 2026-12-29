import type { Browser, CDPSession } from 'playwright-core';
import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import { entryWith } from '../../audit/ledgerRead.js';
import type { AppConfig } from '../../core/options.js';

type Card = { card?: string; driver?: string; date?: string };
type Loss = { type: string; reason: string; exitCode: number };
const ACTION = 'gpu.exited';
const logs = new WeakMap<AppConfig, AuditLog>();
export function trackGraphics(config: AppConfig, audit: AuditLog) { logs.set(config, audit); }

function adapter(devices: unknown): Card {
  const list = Array.isArray(devices) ? devices : [];
  const gpu = list.find(item => item?.active) ?? list[0];
  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  return { card: text(gpu?.deviceString) ?? text(gpu?.vendorString), driver: text(gpu?.driverVersion), date: text(gpu?.driverDate) };
}

function record(audit: AuditLog, detail: Card & { engine: string; reason: string; exitCode?: number }) {
  audit.record({ actor: SYSTEM_ACTOR, action: ACTION, status: 'warning', detail });
}

/** The OS may kill a child during shutdown. Stop listening before the app starts closing its windows. */
export function electronGraphics(audit: AuditLog, info: () => Promise<unknown>) {
  let closing = false;
  let card: Card = {};
  const ready = info().then(data => { card = adapter((data as { gpuDevice?: unknown })?.gpuDevice); }).catch(() => undefined);
  return {
    close() { closing = true; },
    async gone({ type, reason, exitCode }: Loss) {
      if (closing || type !== 'GPU' || reason === 'clean-exit') return;
      await ready;
      record(audit, { engine: 'electron', reason, exitCode, ...card });
    }
  };
}

/** Two samples within five seconds leave room for a missed reply. Zero disables process polling. */
const PERIOD_MS = 2000;
export function watchGraphics(browser: Browser, audit: AuditLog, ms = PERIOD_MS): () => void {
  if (!ms) return () => undefined;
  let session: CDPSession | undefined, pid: number | undefined, card: Card = {};
  let stopped = false, busy = false;
  const sample = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      if (!session) {
        session = await browser.newBrowserCDPSession();
        if (stopped) { await session.detach(); return; }
        void session.send('SystemInfo.getInfo').then(data => { card = adapter(data.gpu.devices); }).catch(() => undefined);
      }
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      const next = processInfo.find(item => item.type.toLowerCase() === 'gpu')?.id;
      if (!next || stopped) return;
      const previous = pid;
      pid = next;
      if (previous && previous !== next) record(audit, { engine: 'chromium', reason: 'process_replaced', ...card });
    } catch {
      void session?.detach().catch(() => undefined);
      session = undefined;
    } finally { busy = false; }
  };
  void sample();
  const timer = setInterval(sample, ms);
  timer.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    void session?.detach().catch(() => undefined);
  };
}

export function attachedGraphics(config: AppConfig, browser: Browser) {
  const audit = logs.get(config), ms = config.browser.gpuWatchMs;
  return audit ? watchGraphics(browser, audit, ms !== undefined && ms >= 0 ? ms : PERIOD_MS) : () => undefined;
}

/** Only on demand. The seven-day window is part of the diagnostic, not a retention rule. */
export async function graphicsReport(audit: AuditLog) {
  const days = 7;
  const events = await audit.read(new Date(Date.now() - days * 86_400_000).toISOString(), e => e.action === ACTION, entryWith('action', ACTION));
  if (events.length < 2) return undefined;
  const { card, driver, date } = (events.at(-1)?.detail ?? {}) as Card;
  return { count: events.length, days, card, driver, date };
}
