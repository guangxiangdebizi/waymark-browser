import type { Express, Response } from 'express';
import type { ServerHooks } from '../core/ports.js';

export interface SseHub {
  emit(event: string, body: unknown): void;
  emitLazy(event: string, body: () => unknown): void;
  /** Leading + trailing coalesced summary broadcast so 30-tab bursts do not flood SSE/IPC. */
  emitSummary(): void;
  attachRoute(app: Express, statusData: () => unknown, initialEvents?: () => Array<[string, unknown]>): void;
}

export function createSseHub(hooks: ServerHooks, summaryThrottleMs = 250): SseHub {
  const streams = new Set<Response>();
  let lastSummaryAt = 0;
  let pendingSummary: ReturnType<typeof setTimeout> | undefined;

  const emit = (event: string, body: unknown): void => {
    // Desktop hooks consume the object itself. Only network subscribers need a JSON frame.
    if (streams.size) {
      const frame = `event: ${event}\ndata: ${JSON.stringify(body)}\n\n`;
      for (const stream of streams) {
        if (!stream.write(frame) && stream.writableLength > 256 * 1024) stream.end();
      }
    }
    hooks.event?.({ type: event, data: body });
  };

  const emitLazy = (event: string, body: () => unknown): void => {
    if (streams.size || hooks.event) emit(event, body());
  };

  const emitSummary = (): void => {
    const now = Date.now();
    const elapsed = now - lastSummaryAt;
    if (elapsed >= summaryThrottleMs && !pendingSummary) {
      lastSummaryAt = now;
      emit('summary', {});
      return;
    }
    if (pendingSummary) return;
    pendingSummary = setTimeout(() => {
      pendingSummary = undefined;
      lastSummaryAt = Date.now();
      emit('summary', {});
    }, Math.max(10, summaryThrottleMs - elapsed));
    pendingSummary.unref?.();
  };

  const attachRoute = (app: Express, statusData: () => unknown, initialEvents?: () => Array<[string, unknown]>): void => {
    app.get('/api/events', (_req, res) => {
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }).flushHeaders();
      streams.add(res);
      let welcome = `event: ready\ndata: {}\n\nevent: status\ndata: ${JSON.stringify(statusData())}\n\n`;
      for (const [ev, data] of initialEvents?.() ?? []) {
        welcome += `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
      }
      res.write(welcome);
      const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
      heartbeat.unref?.();
      res.once('close', () => { streams.delete(res); clearInterval(heartbeat); });
    });
  };

  return { emit, emitLazy, emitSummary, attachRoute };
}
