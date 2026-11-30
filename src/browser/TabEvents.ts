import { EventEmitter } from 'node:events';

/**
 * In the desktop app the shell (electron-main.ts) and the agent runtime run in one process (inprocess.ts). The shell
 * knows why a tab went away: the user closed it, the page closed itself, or its renderer crashed. The runtime only sees
 * the DevTools target disappear. This module carries the reason across, keyed by the shell's tab id (the webContents
 * id), and lets the runtime map its own tabs to shell ids through their DevTools target ids. Nothing here imports
 * Electron; outside the app (tests, the Chrome adapter) no resolver is set and reasons stay unknown.
 */
export type ShellTabEnd = 'user' | 'page' | 'crash';
export interface ShellTabEvent { shellId: number; kind: ShellTabEnd; at: number }

const events = new EventEmitter();
events.setMaxListeners(100);
let resolver: ((targetId: string) => number | undefined) | undefined;

/** The shell says how a DevTools target id maps to its tab id (webContents.fromDevToolsTargetId). */
export function setShellTargetResolver(resolve: ((targetId: string) => number | undefined) | undefined): void { resolver = resolve; }
export function hasShellTargets(): boolean { return Boolean(resolver); }
export function shellIdForTarget(targetId: string): number | undefined {
  try { return resolver?.(targetId); } catch { return undefined; }
}

/** Called by the shell just before (user) or as (page, crash) a tab ends. */
export function reportShellTabEnd(shellId: number, kind: ShellTabEnd): void {
  events.emit('end', { shellId, kind, at: Date.now() } satisfies ShellTabEvent);
}

export function onShellTabEnd(listener: (event: ShellTabEvent) => void): () => void {
  events.on('end', listener);
  return () => { events.off('end', listener); };
}
