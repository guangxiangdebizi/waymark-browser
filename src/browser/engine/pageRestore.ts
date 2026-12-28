import { emitContextsCleared, synthesizeFrameWorlds, SYNTH_TIMEOUT_MS, type HeldFrames, type SessionState, type WorldSynthesisDeps } from './stealthWorlds.js';

/**
 * Back and forward bring a page out of the browser's cache, running and whole. DevTools says so in one event: the root
 * frame navigated, `BackForwardCacheRestore`. It does not tell of the frames in the page again, nor that the page has
 * loaded, and a frame of another process is announced before the page it belongs to. A DevTools client that follows
 * events, as Playwright does, then waits for a load that never comes and knows no frame of the page: "back" took 8
 * seconds, and a sign-in or captcha frame was missing. Here the client hears of the page what Chrome says when asked.
 * The cache stays on: a site can tell when it is off, and a person's Back is instant.
 */
export const isRestore = (msg: { method?: string; params?: { type?: string; frame?: { parentId?: string } } }): boolean =>
  msg.method === 'Page.frameNavigated' && msg.params?.type === 'BackForwardCacheRestore' && !msg.params.frame?.parentId;

type Raw = (raw: string) => void;
interface FrameTarget { sessionId: string; targetInfo: HeldFrames['frames'][number]['info'] }

/** How long after the end of loading a page may still turn out to come from the cache: the two events are neighbours. */
const NEXT_EVENT_MS = 100;

/**
 * Watches a page's own navigation. From the start of a move through its history, frames wait (`holdFrame`) until it is
 * known what came: a page out of the cache takes them in `restorePage`; after anything else they go on as they came.
 */
export function watchHistory({ method, params }: { method: string; params?: any }, sess: SessionState, sendRaw: Raw): void {
  if (method === 'Page.frameStartedNavigating' && params.frameId === sess.rootFrameId) {
    letFramesGo(sess, sendRaw);
    if (params.navigationType === 'historyDifferentDocument') sess.held = { frames: [] };
  } else if (!sess.held) return;
  else if (method === 'Page.frameNavigated' && params.frame.id === sess.rootFrameId) letFramesGo(sess, sendRaw);
  else if (method === 'Page.frameStoppedLoading' && params.frameId === sess.rootFrameId) {
    sess.held.timer ??= setTimeout(() => letFramesGo(sess, sendRaw), NEXT_EVENT_MS);
    sess.held.timer.unref?.();
  }
}
export function holdFrame(sess: SessionState, { sessionId: sid, targetInfo: info }: FrameTarget, raw: string): boolean { return Boolean(sess.held?.frames.push({ raw, sid, info })); }
/** Gone again before anybody was told of it. */
export function dropHeldFrame({ held }: SessionState, sid: string): void { if (held) held.frames = held.frames.filter(frame => frame.sid !== sid); }

function takeFrames(sess: SessionState): HeldFrames['frames'] {
  const { frames = [], timer } = sess.held ?? {};
  clearTimeout(timer);
  sess.held = undefined;
  return frames;
}
function letFramesGo(sess: SessionState, sendRaw: Raw): void { for (const { raw } of takeFrames(sess)) sendRaw(raw); }

const DONE = ['DOMContentLoaded', 'load', 'networkAlmostIdle', 'networkIdle'];

export async function restorePage(deps: WorldSynthesisDeps, raw: string, frame: { id: string; loaderId: string; securityOrigin?: string }, sid: string | undefined, sess: SessionState, sendRaw: Raw): Promise<void> {
  const via = sid ? { sessionId: sid } : {}, say = (method: string, params: Record<string, unknown>) => deps.sendClient({ method, params, ...via });
  const loaded = ({ id, loaderId }: { id: string; loaderId: string }) => { for (const name of DONE) say('Page.lifecycleEvent', { frameId: id, loaderId, name, timestamp: performance.now() / 1000 }); };
  const frames = takeFrames(sess);
  sess.generation++;
  sess.frameCtxs.clear();
  sess.missingWorlds?.clear();
  if (sess.runtimeEnabled) emitContextsCleared(deps.sendClient, sid);
  sendRaw(raw);
  const { generation } = sess, here = () => deps.isSessionAlive(sid, sess) && sess.generation === generation;
  if (sess.runtimeEnabled) await synthesizeFrameWorlds(deps, sid, sess, frame.id, frame.securityOrigin ?? '', true);
  const tree = await deps.upCall('Page.getFrameTree', {}, sid, SYNTH_TIMEOUT_MS).catch(() => undefined);
  const below = async (node: any): Promise<void> => {
    for (const child of node?.childFrames ?? []) {
      if (!here()) return;
      say('Page.frameAttached', { frameId: child.frame.id, parentFrameId: child.frame.parentId });
      say('Page.frameNavigated', { frame: child.frame, type: 'Navigation' });
      if (sess.runtimeEnabled) await synthesizeFrameWorlds(deps, sid, sess, child.frame.id, child.frame.securityOrigin ?? '', false);
      loaded(child.frame);
      await below(child);
    }
  };
  if (tree?.frameTree?.frame?.loaderId === frame.loaderId) await below(tree.frameTree);
  if (!here()) return;
  for (const { raw: attached, info: { targetId: id, url, parentFrameId: parentId = frame.id } } of frames) {
    say('Page.frameAttached', { frameId: id, parentFrameId: parentId });
    // Its address at once; the rest the client asks of the frame's own session.
    say('Page.frameNavigated', { frame: { id, parentId, loaderId: '', url }, type: 'Navigation' });
    sendRaw(attached);
  }
  loaded(frame);
}
