import { randomUUID } from 'node:crypto';
import type { CdpSessionPort, FramePoolPort, FrameWorld, PoolFrame, PoolPage } from '../../core/cdpPort.js';

/** The world is found again by this name, also by a session that comes later: Chrome keeps one per name and document. */
export const WORLD_NAME = '__waymark_isolated_probe';
/** An unused session stays for the time an agent usually takes between two steps, and then leaves the tab alone. */
const LINGER_MS = 60_000;
/**
 * Says in the world itself which one it is: another process counts its contexts from 1 again, so a number is no proof.
 * A symbol, because a page can put an element behind any name of the window, in every world.
 */
const TOKEN = 'globalThis[Symbol.for("waymark.world")]';

/** Opens a session: of the page, or of a frame that has one of its own (out of process). It rejects when there is none. */
export type OpenSession<P, F> = (page: P, frame?: F) => Promise<CdpSessionPort>;

interface Entry<F> {
  sessions: Map<F | 'page', Promise<CdpSessionPort | undefined>>;
  worlds: Map<F, Promise<FrameWorld | undefined>>;
  users: number;
  idle?: NodeJS.Timeout;
  closed?: boolean;
}

/** A script threw in the world; the message is the page engine's own. */
export class WorldScriptError extends Error {}

/**
 * One session per page (and per out-of-process frame) and one isolated world per document, shared by everything that
 * looks at a page (#105). A probe is one Runtime.evaluate then, where it used to be attach, frame tree, world, evaluate
 * and detach.
 *
 * The sessions are guests: they enable no domain and set nothing, so the session that holds the tab's identity (#178)
 * does not notice them. A world that went away with its document is noticed when it is used, and made again once.
 */
export class FrameSessionPool<P extends PoolPage<F>, F extends PoolFrame> implements FramePoolPort<P, F> {
  private readonly entries = new WeakMap<P, Entry<F>>();
  private readonly watched = new WeakSet<P>();

  constructor(private readonly open: OpenSession<P, F>, private readonly lingerMs = LINGER_MS) {}

  /** Runs `use` while the page's sessions are held. */
  async using<T>(page: P, use: () => Promise<T>): Promise<T> {
    const entry = this.entryOf(page);
    clearTimeout(entry.idle);
    entry.users++;
    try { return await use(); }
    finally {
      if (!--entry.users && !entry.closed) {
        entry.idle = setTimeout(() => this.drop(page), this.lingerMs);
        entry.idle.unref?.();
      }
    }
  }

  /** The session that answers for the page, or for `frame` when it runs out of process; undefined when it has none. */
  session(page: P, frame?: F): Promise<CdpSessionPort | undefined> {
    const entry = this.entryOf(page), key = frame && frame !== page.mainFrame() ? frame : 'page';
    let held = entry.sessions.get(key);
    if (!held) {
      const forget = () => { if (entry.sessions.get(key) === held) entry.sessions.delete(key); };
      held = this.open(page, key === 'page' ? undefined : key).then(session => {
        session.on('close', () => { forget(); entry.worlds.clear(); });
        // drop and forgetSession already own the pending detach.
        return session;
      }, () => { forget(); return undefined; });
      entry.sessions.set(key, held);
    }
    return held;
  }

  /** Rebuild the listener probe's world only while its session still lingers. Do not renew its idle timer. */
  async prepareMainFrame(page: P): Promise<void> {
    if (this.entries.get(page)?.sessions.has('page')) await this.acquire(page, page.mainFrame());
  }

  acquire(page: P, frame: F): Promise<FrameWorld | undefined> {
    const { worlds } = this.entryOf(page);
    let world = worlds.get(frame);
    if (!world) {
      const forget = () => { if (worlds.get(frame) === world) worlds.delete(frame); };
      world = this.createWorld(page, frame).then(made => { if (!made) forget(); return made; }, error => { forget(); throw error; });
      worlds.set(frame, world);
    }
    return world;
  }

  /** The frame has another document (or none): its world is gone. Without a frame: all of the page's. */
  invalidate(page: P, frame?: F): void {
    const entry = this.entries.get(page);
    if (frame) entry?.worlds.delete(frame); else entry?.worlds.clear();
  }

  /**
   * One script in the frame's isolated world. undefined: no such world, the caller has to look another way. A script
   * that throws is a WorldScriptError; it has run, and is not run again. `awaited`: the script is a promise, and its
   * result is the answer.
   */
  async evaluate<T>(page: P, frame: F, expression: string, { awaited = false } = {}): Promise<{ value: T } | undefined> {
    return await this.using(page, async () => {
      const entry = this.entryOf(page);
      for (let attempt = 0; attempt < 2 && !frame.isDetached(); attempt++) {
        const world = await this.acquire(page, frame).catch(() => undefined);
        if (entry.closed || frame.isDetached()) return undefined;
        if (!world) { if (attempt) break; this.forgetSession(page, frame); continue; }
        const answer = await evaluateIn<T>(world, expression, awaited).catch(error => { if (error instanceof WorldScriptError) throw error; return undefined; });
        if (entry.closed || frame.isDetached()) return undefined;
        if (answer) return answer;
        this.invalidate(page, frame);
      }
      return undefined;
    });
  }

  /** Lets go of the page's sessions now. */
  drop(page: P): void {
    const entry = this.entries.get(page);
    if (!entry) return;
    this.entries.delete(page);
    entry.closed = true;
    clearTimeout(entry.idle);
    for (const held of entry.sessions.values()) void held.then(session => session?.detach()).catch(() => undefined);
  }

  private entryOf(page: P): Entry<F> {
    let entry = this.entries.get(page);
    if (!entry) this.entries.set(page, entry = { sessions: new Map(), worlds: new Map(), users: 0 });
    if (!this.watched.has(page)) {
      this.watched.add(page);
      page.on('framenavigated', frame => this.invalidate(page, frame));
      page.on('framedetached', frame => this.forgetSession(page, frame));
      page.on('close', () => this.drop(page));
    }
    return entry;
  }

  /** A frame can move to another process and back, and then it is another session that answers for it. */
  private forgetSession(page: P, frame: F): void {
    const entry = this.entries.get(page), held = entry?.sessions.get(frame);
    this.invalidate(page, frame);
    if (!held) return;
    entry!.sessions.delete(frame);
    void held.then(session => session?.detach()).catch(() => undefined);
  }

  private async createWorld(page: P, frame: F): Promise<FrameWorld | undefined> {
    const entry = this.entryOf(page);
    const own = frame === page.mainFrame() ? undefined : await this.session(page, frame);
    if (entry.closed || frame.isDetached()) return undefined;
    const session = own ?? await this.session(page);
    if (!session || entry.closed || frame.isDetached()) return undefined;
    const tree = (await session.send('Page.getFrameTree') as { frameTree?: TreeNode }).frameTree;
    const frameId = own || frame === page.mainFrame() ? tree?.frame.id : tree && inProcessId(tree, page, frame);
    if (!frameId) return undefined;
    const { executionContextId: worldId } = await session.send('Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME, grantUniveralAccess: true }) as { executionContextId: number };
    // The name brings back the world of an earlier session with what is in it, its token too.
    const { result } = await session.send('Runtime.evaluate', { contextId: worldId, expression: `${TOKEN} ??= ${JSON.stringify(randomUUID())}`, returnByValue: true }) as { result: { value: string } };
    return { session, frameId, worldId, token: result.value };
  }
}

interface TreeNode { frame: { id: string; url?: string; urlFragment?: string; name?: string }; childFrames?: TreeNode[] }

/**
 * The DevTools id of a frame that shares the page's process. The tree has no link to Playwright's frames, so they are
 * matched by address and name, and of several alike by their order, which is the document's in both. When the numbers
 * differ the page is changing, and no answer is better than another frame's.
 */
function inProcessId<F extends PoolFrame>(tree: TreeNode, page: PoolPage<F>, frame: F): string | undefined {
  const hits: string[] = [];
  const walk = (node: TreeNode) => {
    if (node !== tree && `${node.frame.url ?? ''}${node.frame.urlFragment ?? ''}` === frame.url() && (node.frame.name ?? '') === frame.name()) hits.push(node.frame.id);
    for (const child of node.childFrames ?? []) walk(child);
  };
  walk(tree);
  if (!hits.length) return undefined;
  const alike = page.frames().filter(other => other !== page.mainFrame() && !other.isDetached() && other.url() === frame.url() && other.name() === frame.name());
  return alike.length === hits.length ? hits[alike.indexOf(frame)] : undefined;
}

/** undefined: the world is not there any more, and nothing ran. */
async function evaluateIn<T>({ session, worldId, token }: FrameWorld, expression: string, awaited: boolean): Promise<{ value: T } | undefined> {
  const answer = awaited ? `(${expression}\n).then(value => ({ value }))` : `{ value: (${expression}\n) }`;
  const guarded = `${TOKEN} === ${JSON.stringify(token)} ? ${answer} : null`;
  const reply = await session.send('Runtime.evaluate', { contextId: worldId, expression: guarded, returnByValue: true, awaitPromise: awaited }) as { result: { value?: { value: T } | null }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
  if (reply.exceptionDetails) throw new WorldScriptError(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? 'The script failed in the page.');
  return reply.result.value ?? undefined;
}
