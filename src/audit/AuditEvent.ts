import type { Actor } from './Actor.js';

export interface AuditEvent {
  id: string;
  sequence: number;
  timestamp: string;
  session: string;
  actor?: Actor;
  run?: string;
  pageId?: number;
  profile?: string;
  action: string;
  target?: unknown;
  basisSnapshotId?: string;
  basisSnapshotHash?: string;
  before?: { url: string; title: string };
  after?: { url: string; title: string };
  durationMs?: number;
  status: 'started' | 'success' | 'failure' | 'info' | 'warning' | 'debug';
  error?: string;
  detail?: unknown;
  capabilities?: Array<{ id: string; version: string }>;
  screenshot?: string;
}
