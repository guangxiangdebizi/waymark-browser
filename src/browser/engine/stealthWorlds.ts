import type { DevicePersona } from '../persona/PersonaCatalog.js';

export const WORKER_TYPES = new Set(['worker', 'shared_worker', 'service_worker']);
export const SYNTH_TIMEOUT_MS = 1200;
/** Tries for a frame that Chrome says it does not have. One it is only slow to answer for is asked again until it answers or is gone. */
export const MAX_WORLD_RETRIES = 6;
const RETRY_MS = 120, RETRY_MOST_MS = 2000, PATIENCE_MOST_MS = 3000;
export const LIFECYCLE_RETRY = new Set([
  'Page.domContentEventFired',
  'Page.loadEventFired',
  'Page.frameStoppedLoading',
  'Page.lifecycleEvent'
]);
/** Page.lifecycleEvent names that mean the document is parsed; earlier ones would only burn retries. */
export const READY_LIFECYCLE = new Set(['DOMContentLoaded', 'load', 'networkAlmostIdle', 'networkIdle']);

export interface MissingWorldState {
  needDefault: boolean;
  needUtility: boolean;
  origin: string;
  isRoot: boolean;
  tries: number;
  /** Times in a row that no answer came in time. The next one is asked for later, and waited for longer. */
  slow: number;
  generation: number;
}

/** Frames of other processes that were announced before the page they belong to (pageRestore.ts). */
export interface HeldFrames { frames: Array<{ raw: string; sid: string; info: { targetId: string; url: string; parentFrameId?: string } }>; timer?: NodeJS.Timeout }

export interface SessionState {
  type: string;
  /** The client let go of this target; the proxy stays attached, because its overrides last as long as the session (#144). */
  kept?: boolean;
  /** The DevTools target of this session. */
  targetId?: string;
  /** Another session holds this target's identity: this one gets no overrides and takes no pictures itself (#178). */
  guestOf?: string;
  /** The session that reported this one; none for a target the browser itself reported. */
  parentSid?: string;
  /** The first of the pages that opened each other, up to this one. They can reach each other, so those of one site share a process. */
  group?: string;
  /** The browser context (in the desktop app: the profile's session) this target belongs to. */
  context?: string;
  /** What a service worker was given. */
  persona?: DevicePersona;
  rootFrameId?: string;
  /** During a move through the history: frames that wait for their page (pageRestore.ts). */
  held?: HeldFrames;
  /** Host of the document in that frame. */
  host?: string;
  utilityWorld: string;
  runtimeEnabled: boolean;
  stealthInjected: boolean;
  waitingForDebugger?: boolean;
  pendingEnableId?: number;
  pendingWorkerDisable?: boolean;
  workerContextSeen?: boolean;
  workerDisableTimer?: NodeJS.Timeout;
  retryTimer?: NodeJS.Timeout;
  generation: number;
  /** The injection under way or done, which a paused target waits for before it may run. */
  stealth?: Promise<void>;
  chain: Promise<void>;
  /** Pieces of work in `chain` that are not over. */
  queued: number;
  frameCtxs: Map<string, Set<number>>;
  /** Frames missing their default and/or utility execution contexts; retried on lifecycle events (#63). */
  missingWorlds?: Map<string, MissingWorldState>;
}

export type UpCall = (method: string, params?: Record<string, unknown>, sid?: string, timeoutMs?: number) => Promise<any>;
export type SendClient = (obj: Record<string, unknown>) => void;

export interface WorldSynthesisDeps {
  upCall: UpCall;
  sendClient: SendClient;
  isSessionAlive: (sid: string | undefined, sess: SessionState) => boolean;
}

export function createSessionState(): SessionState {
  return {
    type: 'page',
    utilityWorld: '__playwright_utility_world__',
    runtimeEnabled: false,
    stealthInjected: false,
    generation: 0,
    chain: Promise.resolve(),
    queued: 0,
    frameCtxs: new Map()
  };
}

export function clearSessionTimers(sess: SessionState): void {
  clearTimeout(sess.held?.timer);
  if (sess.workerDisableTimer) { clearTimeout(sess.workerDisableTimer); sess.workerDisableTimer = undefined; }
  if (sess.retryTimer) { clearTimeout(sess.retryTimer); sess.retryTimer = undefined; }
}

/** True when `frame` is the root frame of `sess`, including out-of-process iframe targets whose parentId lives in another target. */
export function isSessionRoot(sess: SessionState, frame: { id?: string; parentId?: string }): boolean {
  return !frame.parentId || (Boolean(sess.rootFrameId) && frame.id === sess.rootFrameId);
}

/**
 * Serialize session work without ever allowing one rejection to poison the promise chain. With nothing under way, work
 * begins at once, and work that needs no wait is then over: an event handed on a moment later would come after the
 * answer that Chrome sent behind it, and Playwright would go on with an address or a frame that is no longer right.
 */
export function enqueueSession(sess: SessionState, work: () => Promise<void> | void): void {
  let under: Promise<void> | void;
  if (sess.queued) under = sess.chain.then(work);
  else try { under = work(); } catch { return; }
  if (!under) return;
  sess.queued++;
  sess.chain = under.catch(() => undefined).then(() => { sess.queued--; });
}

const timedOut = (error: unknown): boolean => error instanceof Error && error.message.startsWith('CDP timeout:');

export function parseContextId(objectId: unknown): number {
  if (typeof objectId !== 'string' || !objectId) return 0;
  if (objectId.startsWith('{')) {
    try { return Number(JSON.parse(objectId).injectedScriptId) || 0; } catch { return 0; }
  }
  return Number(objectId.split('.')[1]) || 0;
}

export function emitContextsCleared(sendClient: SendClient, sid: string | undefined): void {
  sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextsCleared', params: {} });
}

export function emitContextDestroyed(sendClient: SendClient, sid: string | undefined, ids: Iterable<number>): void {
  for (const executionContextId of ids) {
    sendClient({ ...(sid ? { sessionId: sid } : {}), method: 'Runtime.executionContextDestroyed', params: { executionContextId } });
  }
}

function recordAndEmitContext(
  sendClient: SendClient,
  sid: string | undefined,
  sess: SessionState,
  frameId: string,
  contextId: number,
  origin: string,
  name: string,
  isDefault: boolean
): void {
  let set = sess.frameCtxs.get(frameId);
  if (!set) { set = new Set(); sess.frameCtxs.set(frameId, set); }
  if (set.has(contextId)) return;
  set.add(contextId);
  const kind = isDefault ? 'default' : 'isolated';
  const uniqueId = `${isDefault ? 'main' : 'util'}-${frameId}-${contextId}`;
  sendClient({
    ...(sid ? { sessionId: sid } : {}),
    method: 'Runtime.executionContextCreated',
    params: { context: { id: contextId, origin, name, uniqueId, auxData: { isDefault, type: kind, frameId } } }
  });
}

async function resolveDefaultOnce(
  upCall: UpCall,
  sid: string | undefined,
  frameId: string,
  isRoot: boolean,
  patienceMs: number
): Promise<{ id: number; timedOut: boolean }> {
  try {
    let backendNodeId: number | undefined;
    if (isRoot) {
      backendNodeId = (await upCall('DOM.getDocument', { depth: 0 }, sid, patienceMs))?.root?.backendNodeId;
    } else {
      const owner = await upCall('DOM.getFrameOwner', { frameId }, sid, patienceMs);
      const desc = await upCall('DOM.describeNode', { backendNodeId: owner.backendNodeId, depth: 1, pierce: true }, sid, patienceMs);
      backendNodeId = desc?.node?.contentDocument?.backendNodeId;
    }
    if (!backendNodeId) return { id: 0, timedOut: false };
    const resolved = await upCall('DOM.resolveNode', { backendNodeId }, sid, patienceMs);
    return { id: parseContextId(resolved?.object?.objectId), timedOut: false };
  } catch (error) { return { id: 0, timedOut: timedOut(error) }; }
}

async function createUtilityWorld(
  upCall: UpCall,
  sid: string | undefined,
  frameId: string,
  worldName: string,
  patienceMs: number
): Promise<{ id: number; timedOut: boolean }> {
  try {
    const iso = await upCall('Page.createIsolatedWorld', { frameId, worldName, grantUniveralAccess: true }, sid, patienceMs);
    return { id: Number(iso?.executionContextId) || 0, timedOut: false };
  } catch (error) { return { id: 0, timedOut: timedOut(error) }; }
}

function scheduleMissingRetry(deps: WorldSynthesisDeps, sid: string | undefined, sess: SessionState): void {
  if (sess.retryTimer || !sess.missingWorlds?.size) return;
  sess.retryTimer = setTimeout(() => {
    sess.retryTimer = undefined;
    if (!deps.isSessionAlive(sid, sess) || !sess.runtimeEnabled || !sess.missingWorlds?.size) return;
    enqueueSession(sess, () => retryMissingWorlds(deps, sid, sess, { all: true }));
  }, Math.min(RETRY_MOST_MS, RETRY_MS * 2 ** Math.min(...[...sess.missingWorlds.values()].map(item => item.slow))));
  sess.retryTimer.unref?.();
}

export async function synthesizeFrameWorlds(
  deps: WorldSynthesisDeps,
  sid: string | undefined,
  sess: SessionState,
  frameId: string,
  origin: string,
  isRoot: boolean,
  needs?: { needDefault?: boolean; needUtility?: boolean }
): Promise<void> {
  const gen = sess.generation;
  let needDefault = needs?.needDefault ?? true;
  let needUtility = needs?.needUtility ?? Boolean(sess.utilityWorld), late = false;
  const patienceMs = Math.min(PATIENCE_MOST_MS, SYNTH_TIMEOUT_MS * 2 ** (sess.missingWorlds?.get(frameId)?.slow ?? 0));

  if (needDefault) {
    let attempt = await resolveDefaultOnce(deps.upCall, sid, frameId, isRoot, patienceMs);
    if (!attempt.id && !attempt.timedOut && deps.isSessionAlive(sid, sess) && sess.generation === gen) {
      await new Promise(r => setTimeout(r, 25));
      if (deps.isSessionAlive(sid, sess) && sess.generation === gen) {
        attempt = await resolveDefaultOnce(deps.upCall, sid, frameId, isRoot, patienceMs);
      }
    }
    if (!deps.isSessionAlive(sid, sess) || sess.generation !== gen) return;
    late = attempt.timedOut;
    if (attempt.id > 0) {
      recordAndEmitContext(deps.sendClient, sid, sess, frameId, attempt.id, origin, '', true);
      needDefault = false;
    }
  }

  // The tab's events wait behind this, a dialog's too, so a page that just gave no answer is not asked a second question.
  if (late) needUtility &&= Boolean(sess.utilityWorld);
  else if (needUtility && sess.utilityWorld) {
    const { id: utilId, timedOut: noAnswer } = await createUtilityWorld(deps.upCall, sid, frameId, sess.utilityWorld, patienceMs);
    late = noAnswer;
    if (!deps.isSessionAlive(sid, sess) || sess.generation !== gen) return;
    if (utilId > 0) {
      recordAndEmitContext(deps.sendClient, sid, sess, frameId, utilId, origin, sess.utilityWorld, false);
      needUtility = false;
    }
  } else {
    needUtility = false;
  }

  updateMissingWorlds(deps, sid, sess, frameId, { needDefault, needUtility, origin, isRoot, generation: gen }, late);
}

function updateMissingWorlds(
  deps: WorldSynthesisDeps,
  sid: string | undefined,
  sess: SessionState,
  frameId: string,
  state: Omit<MissingWorldState, 'tries' | 'slow'>,
  late: boolean
): void {
  if (!state.needDefault && !state.needUtility) {
    sess.missingWorlds?.delete(frameId);
    return;
  }
  const prev = sess.missingWorlds?.get(frameId);
  const tries = (prev?.tries ?? 0) + (late ? 0 : 1), slow = late ? (prev?.slow ?? 0) + 1 : 0;
  if (tries <= MAX_WORLD_RETRIES) {
    (sess.missingWorlds ??= new Map()).set(frameId, { ...state, tries, slow });
    scheduleMissingRetry(deps, sid, sess);
  } else {
    sess.missingWorlds?.delete(frameId);
  }
}

export async function retryMissingWorlds(
  deps: WorldSynthesisDeps,
  sid: string | undefined,
  sess: SessionState,
  filter?: { frameId?: string; all?: boolean }
): Promise<void> {
  if (!sess.missingWorlds?.size) return;
  for (const [id, info] of [...sess.missingWorlds]) {
    if (!filter?.all && (filter?.frameId ? id !== filter.frameId : !info.isRoot)) continue;
    if (info.generation !== sess.generation) { sess.missingWorlds.delete(id); continue; }
    await synthesizeFrameWorlds(deps, sid, sess, id, info.origin, info.isRoot, {
      needDefault: info.needDefault,
      needUtility: info.needUtility
    });
  }
}

export async function syncUtilityWorldAcrossTree(
  deps: WorldSynthesisDeps,
  sid: string | undefined,
  sess: SessionState,
  worldName: string
): Promise<void> {
  try {
    const tree = await deps.upCall('Page.getFrameTree', {}, sid, SYNTH_TIMEOUT_MS);
    if (tree?.frameTree?.frame?.id) sess.rootFrameId = tree.frameTree.frame.id;
    const walk = async (node: any): Promise<void> => {
      if (!node?.frame?.id || !deps.isSessionAlive(sid, sess)) return;
      const frame = node.frame;
      const origin = frame.securityOrigin ?? '';
      const isRoot = isSessionRoot(sess, frame);
      const { id: utilId, timedOut: late } = await createUtilityWorld(deps.upCall, sid, frame.id, worldName, SYNTH_TIMEOUT_MS);
      if (utilId > 0) {
        recordAndEmitContext(deps.sendClient, sid, sess, frame.id, utilId, origin, worldName, false);
        const existing = sess.missingWorlds?.get(frame.id);
        if (existing) {
          existing.needUtility = false;
          if (!existing.needDefault) sess.missingWorlds?.delete(frame.id);
        }
      } else {
        const existing = sess.missingWorlds?.get(frame.id);
        updateMissingWorlds(deps, sid, sess, frame.id, {
          needDefault: existing?.needDefault ?? false,
          needUtility: true,
          origin,
          isRoot,
          generation: sess.generation
        }, late);
      }
      for (const child of node.childFrames ?? []) await walk(child);
    };
    await walk(tree?.frameTree);
  } catch { /* target closed or unsupported */ }
}

export async function finishRuntimeEnable(
  deps: WorldSynthesisDeps,
  sid: string | undefined,
  sess: SessionState,
  msgId: number
): Promise<void> {
  try {
    const tree = await deps.upCall('Page.getFrameTree', {}, sid, SYNTH_TIMEOUT_MS);
    if (tree?.frameTree?.frame?.id) sess.rootFrameId = tree.frameTree.frame.id;
    const walk = async (node: any): Promise<void> => {
      if (!node?.frame?.id || !deps.isSessionAlive(sid, sess)) return;
      const frame = node.frame;
      await synthesizeFrameWorlds(deps, sid, sess, frame.id, frame.securityOrigin ?? '', isSessionRoot(sess, frame));
      for (const child of node.childFrames ?? []) await walk(child);
    };
    await walk(tree?.frameTree);
  } catch (error) {
    // Else: the target closed, or has no frames.
    if (timedOut(error) && sess.rootFrameId && deps.isSessionAlive(sid, sess)) updateMissingWorlds(deps, sid, sess, sess.rootFrameId, { needDefault: true, needUtility: Boolean(sess.utilityWorld), origin: '', isRoot: true, generation: sess.generation }, true);
  }
  deps.sendClient({ id: msgId, ...(sid ? { sessionId: sid } : {}), result: {} });
}
