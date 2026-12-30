import type { Actor } from '../../audit/Actor.js';
import type { AuditEvent } from '../../audit/AuditLog.js';
import type { ControlCause } from '../../core/abortRegistry.js';
import type { AppConfig } from '../../core/options.js';
import type { ConfirmDecision, ConfirmRequest, SafetyOptions } from '../../core/safetyTypes.js';
import type { TabOwnership, Task } from '../../core/taskPorts.js';
import { ERROR_CODES, WaymarkError, type ErrorCode } from '../../errors.js';
import type { LagSummary } from '../hygiene/SelfHealthMonitor.js';

/**
 * The typed Node IPC protocol between the control plane and its engine shards (issue #10). Requests are calls of a
 * runtime method under an actor; every answer carries the shard's live tab table so the control plane's bookkeeping
 * (ownership, focus, profiles, tabs list) stays exact; events stream ledger entries and health beats.
 */
export const SHARD_METHODS = [
  'openTab', 'navigateAction', 'tabs', 'read', 'snapshot', 'act', 'batch', 'upload', 'wait', 'screenshot', 'evaluate', 'diff',
  'grepSource', 'pdf', 'cookies', 'authStatus', 'profiles', 'profilesHealth', 'parkProfile', 'parkTab', 'health', 'reconcile', 'restoreLazyTabs', 'shutdown'
] as const;
export type ShardMethod = typeof SHARD_METHODS[number];
/** Calls that may create a tab: the control plane reserves its next global page id for them. */
export const OPENING_METHODS = new Set<ShardMethod>(['openTab', 'navigateAction', 'read', 'batch', 'act']);
/** Page ids a shard gives tabs it did not open on request (popups): far above the control plane's sequence. */
export const SHARD_ID_SPACE = 1_000_000;

export interface ShardTab {
  id: number;
  url: string;
  title: string;
  profile: string;
  opener?: Pick<Actor, 'agent' | 'session' | 'window' | 'taskId'>;
  ownership?: TabOwnership;
  lazy?: boolean;
  /** How long nobody has used the live page, by the shard's monotonic clock (#100). */
  idleMs?: number;
}

export interface ShardHealth {
  pid: number;
  pages: number;
  renderers: number;
  processCounts: Record<string, number>;
  eventLoopLagMs: LagSummary;
  cdpRttP90Ms: number;
  openP90Ms: number;
  inFlightOpens: number;
  /** Its browser processes, which the control plane measures together with all others (#100). */
  engines: Array<{ profile: string; pid: number }>;
  at: string;
}

export interface ShardBoot { shardId: number; config: AppConfig; baseUserDataDir: string; heartbeatMs: number }

export interface SerializedError { name: string; message: string; code?: ErrorCode; data?: Record<string, unknown> }

export type ShardRequest =
  | { type: 'boot'; boot: ShardBoot }
  | { type: 'call'; id: number; method: ShardMethod; args: unknown[]; actor?: Actor; reserve?: number; task?: Task; localPreview?: boolean; endsAt?: number }
  | { type: 'abort-call'; id: number }
  | { type: 'cancel'; pageId?: number; taskId?: string; all?: boolean; reason: string; by?: ControlCause }
  /** The person's safety settings as they are now, whether a confirmation surface is up, and loop counters to clear. */
  | { type: 'safety'; safety?: SafetyOptions; confirmAvailable: boolean; resetLoop?: { pageId?: number } }
  /** Idle behaviour (#162): the owner's current settings, and a task as it is now that it ended. */
  | { type: 'idle'; ambientMouse: AppConfig['browser']['ambientMouse']; task?: Task }
  | { type: 'confirm-result'; decision: ConfirmDecision };

export type ShardResponse =
  | { type: 'result'; id: number; ok: true; value: unknown; tabs: ShardTab[] }
  | { type: 'result'; id: number; ok: false; error: SerializedError; tabs: ShardTab[] };

export type ShardEvent =
  | { type: 'ready'; pid: number }
  | { type: 'boot-failed'; error: SerializedError }
  | { type: 'audit'; event: AuditEvent }
  | { type: 'health'; health: ShardHealth; tabs: ShardTab[] }
  /** A shard action needs the person's confirmation: the control plane shows its own surface and answers. */
  | { type: 'confirm'; callId: number; request: ConfirmRequest }
  | { type: 'confirm-cancel'; requestId: string };

export type ShardMessage = ShardResponse | ShardEvent;

export function serializeError(error: unknown): SerializedError {
  if (error instanceof WaymarkError) return { name: error.name, message: error.message, code: error.code, data: plain(error.data) };
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: 'Error', message: String(error) };
}

export function reviveError(error: SerializedError, shardId: number): Error {
  if (error.code && (ERROR_CODES as readonly string[]).includes(error.code)) return new WaymarkError(error.code, error.message, { ...error.data, shard: shardId });
  const revived = new Error(error.message);
  revived.name = error.name;
  return revived;
}

/** Structured clone turns Buffers into Uint8Arrays; screenshots and PDFs are Buffers again on this side. */
export function reviveBuffers<T>(value: T, depth = 0): T {
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength) as T;
  if (depth > 3 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => reviveBuffers(item, depth + 1)) as T;
  for (const [key, item] of Object.entries(value)) (value as Record<string, unknown>)[key] = reviveBuffers(item, depth + 1);
  return value;
}

/** Data that survives structured clone (no functions, no class instances that would lose their methods). */
export function plain<T>(value: T): T {
  try { return JSON.parse(JSON.stringify(value)) as T; } catch { return {} as T; }
}
