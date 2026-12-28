import type { CoreFailure } from './coreFailure.js';
import type { ReadEcho } from './egress.js';
import type { NodeExits } from './exits.js';
import type { ResolverConflict, ResolverSuggestion } from './nodeResolvers.js';
import type { AdaptiveStatus, CheckResolver } from './adaptiveResolvers.js';
import type { FeedBook } from './feedBook.js';
import type { NodeCache } from './nodeStore.js';
import type { LaunchCore } from './mihomo.js';

/** A profile that had a node now leaves through another one (#60). */
export interface NodeChange { profile: string; from: string; to: string; region?: string }
export type PoolEvent = { action: string; detail: Record<string, string | number>; status: 'info' | 'warning' };
export interface PoolDependencies {
  timezone?: string;
  adapters?: () => Promise<import('../../core/platform/HostPlatform.js').Adapters>;
  /** Left out: the nodes are kept in memory only (nodeStore.ts). `lists` has those of the lists for everybody. */
  cache?: NodeCache;
  lists?: NodeCache;
  checkResolver?: CheckResolver;
  fetch?: typeof fetch; launch?: LaunchCore; healthUrl?: string; retryMs?: number; healthMs?: number; refreshMs?: number; log?: (event: PoolEvent) => void;
  /** Ceiling of the growing delay between transient failures (default 5 min). */
  maxRetryMs?: number;
  /** Delay after a permanent failure, such as an OS policy block (default 15 min); a restart retries at once. */
  permanentRetryMs?: number;
  /** Whether a profile keeps no sign-ins: it may have the nodes of lists for everybody, and any other node when its own is gone (#321, #326). Left out: none does. */
  anonymous?: (profile: string) => boolean;
  /** Profiles that nobody uses when the pool is made. They begin at rest, also after a run that was cut off and gave nothing back. */
  idle?: Iterable<string>;
  /** Where nodes were measured to leave. Left out: they are not measured, and their names count. */
  exits?: NodeExits;
  echo?: (port: number, stop: AbortSignal) => ReadEcho;
  resolve?: ConstructorParameters<typeof FeedBook>[2];
}
/**
 * What `waymark profiles` shows of the managed pool: sanitized, without URLs, node hosts, paths or secrets. Only
 * `resolvers.suggested` names domains and resolvers, those the operator would have to approve (#81).
 */
export interface PoolStatus {
  state: 'idle' | 'running' | 'failed';
  failure?: CoreFailure & { since: string; attempts: number; nextAttempt?: string };
  resolvers?: { hosts: number; conflicts: ResolverConflict[]; uncovered: Array<{ subscription: number; hosts: number }>; suggested?: ResolverSuggestion[]; adaptive?: AdaptiveStatus };
}

/** A node as lists show it: never its host, port or password. `region` is where it was measured to leave, and `label` what its name says when that is another country. `delay` is null after a check it did not answer. */
export interface NodeView { id: string; name: string; type: string; region?: string; label?: string; measured?: true; subscription?: number; publicList?: number; delay?: number | null; checkedAt?: string; freshness?: 'fresh' | 'previous' | 'pending'; /** unchecked: the person agreed. refused: the list asks for it, and it is checked all the same. */ certificate?: 'unchecked' | 'refused'; usedBy: string[] }

/** Where a node leaves, as far as that is known. */
export interface PoolExit { node: string; country?: string }
