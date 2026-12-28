import { EventEmitter } from 'node:events';
import type { CdpSessionPort, PoolFrame, PoolPage } from '../../src/core/cdpPort.js';

/**
 * A browser of a few lines behind the session port (#105): documents with isolated worlds, frames in and out of the
 * page's process, commands counted, answers as late or as broken as a test wants them. Nothing here has a clock of its
 * own, so what a test sees does not depend on the machine.
 */
export interface FakeDocument { id: number; worlds: Map<string, number>; tokens: Map<number, string> }

export class FakeFrame implements PoolFrame {
  document: FakeDocument;
  detached = false;
  constructor(readonly page: FakePage, readonly id: string, public address: string, readonly label = '', readonly parent: FakeFrame | null = null, public outOfProcess = false) { this.document = page.newDocument(); }
  url() { return this.address; }
  name() { return this.label; }
  parentFrame() { return this.parent; }
  isDetached() { return this.detached; }
}

export class FakePage extends EventEmitter implements PoolPage<FakeFrame> {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly sessions = new Set<FakeCdpPort>();
  readonly list: FakeFrame[] = [];
  attached = 0;
  /** Awaited before a command is answered; a test holds a reply back or rejects it here. */
  before: (method: string, params: Record<string, unknown>) => Promise<void> | void = () => undefined;
  /** What a script answers, by its text. */
  run: (script: string, frame: FakeFrame) => unknown = script => script;
  private nextContext = 1;
  private nextDocument = 1;

  constructor(address = 'https://a.test/') { super(); this.list.push(new FakeFrame(this, 'main', address)); }
  mainFrame() { return this.list[0]; }
  frames() { return this.list.filter(frame => !frame.detached); }
  newDocument(): FakeDocument { return { id: this.nextDocument++, worlds: new Map(), tokens: new Map() }; }
  count(method: string) { return this.calls.filter(call => call.method === method).length; }

  addFrame(id: string, address: string, options: { name?: string; outOfProcess?: boolean } = {}): FakeFrame {
    const frame = new FakeFrame(this, id, address, options.name, this.list[0], options.outOfProcess);
    this.list.push(frame);
    return frame;
  }
  /** A new document. `restart`: in a new process, which counts its contexts from 1 again. `silent`: the event is late. */
  navigate(frame: FakeFrame, address: string, options: { restart?: boolean; silent?: boolean } = {}): void {
    frame.address = address;
    frame.document = this.newDocument();
    if (options.restart) { this.nextContext = 1; frame.document.worlds.set('main', this.nextContext++); }
    if (!options.silent) this.emit('framenavigated', frame);
  }
  detach(frame: FakeFrame): void { frame.detached = true; this.emit('framedetached', frame); }

  readonly open = async (_page: FakePage, frame?: FakeFrame): Promise<CdpSessionPort> => {
    if (frame && !frame.outOfProcess) throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
    this.attached++;
    const session = new FakeCdpPort(this, frame ?? this.list[0]);
    this.sessions.add(session);
    return session;
  };
  context(): number { return this.nextContext++; }
}

export class FakeCdpPort extends EventEmitter implements CdpSessionPort {
  private gone = false;
  constructor(private readonly page: FakePage, private readonly root: FakeFrame) { super(); }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (this.gone) throw new Error('Target page, context or browser has been closed');
    this.page.calls.push({ method, params });
    await this.page.before(method, params);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: this.root.id, url: this.root.url() }, childFrames: this.inProcess().filter(frame => frame !== this.root).map(frame => ({ frame: { id: frame.id, url: frame.url(), name: frame.name() } })) } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: this.world(String(params.frameId), String(params.worldName)) };
    if (method === 'Runtime.evaluate') return this.evaluate(Number(params.contextId), String(params.expression));
    return {};
  }

  async detach(): Promise<void> { if (this.gone) return; this.gone = true; this.page.sessions.delete(this); this.emit('close'); }

  /** The frames this session answers for: its own, and for the page's session those that share its process. */
  private inProcess() { return this.root.parent ? [this.root] : this.page.list.filter(frame => !frame.detached && (frame === this.root || !frame.outOfProcess)); }
  private world(frameId: string, name: string): number {
    const frame = this.inProcess().find(item => item.id === frameId);
    if (!frame) throw new Error('No frame for given id found');
    const known = frame.document.worlds.get(name) ?? this.page.context();
    frame.document.worlds.set(name, known);
    return known;
  }
  private evaluate(contextId: number, expression: string) {
    const frame = this.inProcess().find(item => [...item.document.worlds.values()].includes(contextId));
    if (!frame) throw new Error('Cannot find context with specified id');
    const { tokens } = frame.document, naming = /^globalThis\[.*?\] \?\?= (".*")$/.exec(expression);
    if (naming) { if (!tokens.has(contextId)) tokens.set(contextId, JSON.parse(naming[1])); return { result: { value: tokens.get(contextId) } }; }
    const guarded = /^globalThis\[.*?\] === (".*?") \? \{ value: \(([\s\S]*)\n\) \} : null$/.exec(expression);
    if (!guarded) return { result: { value: this.page.run(expression, frame) } };
    if (JSON.parse(guarded[1]) !== tokens.get(contextId)) return { result: { value: null } };
    try { return { result: { value: { value: this.page.run(guarded[2], frame) } } }; }
    catch (error) { return { result: {}, exceptionDetails: { exception: { description: String(error) } } }; }
  }
}
