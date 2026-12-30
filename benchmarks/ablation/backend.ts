import type { ElementHandle, Page } from 'playwright-core';
import { runAs, type Actor } from '../../src/audit/Actor.js';
import type { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { refLocator } from '../../src/browser/perception/refWorld.js';
import type { WaitSpec } from '../../src/mcp/normalize.js';
import type { PageState } from './aborts.js';
import type { AttemptGuard } from './navGuard.js';
import { documentVersion, fullAccessibilityTree, sameSemantics } from './observe.js';

/**
 * The browser side of a tool call. The Waymark backend calls the BrowserRuntime entry points the MCP tools call
 * (src/mcp/tools/*) inside runAs(actor), so per-session caches (snapshot deltas, conditional reads) belong to this
 * attempt only. act receives the input already normalised by actionSchema.toRuntimeAct; there is no batch here: the
 * harness dispatches batch and replay steps one by one (stepRunner.ts).
 */

/**
 * Arm R: what the compact snapshot could reach versus what the full tree shows (protocol full_ax.refs). Review r6
 * §2.5: the two captures count as one only if the tab kept its document and every compact ref still sits on the DOM
 * node it was given to (same_entity). Review r8 §1: the same node can change meaning in place, so every compact ref's
 * role, accessible name, state and target must also be equal in both captures (semantic_changed_refs empty) and the
 * document version must not have moved (document_version_changed false: no DOM change between the snapshot and the
 * tree; a snapshot writes nothing into the page). Any conflict re-takes the pair once; a conflict that is still there
 * marks the observation not comparable.
 */
export interface Reachability {
  compact_refs: number; shown_refs: number; missing_refs: string[]; frames_included: number; frames_not_included: number;
  same_document: boolean; same_entity: boolean; changed_refs: string[]; semantic_changed_refs: string[]; document_version_changed: boolean;
  retaken: boolean; comparable: boolean;
}

/** The nodes refs named when a call began (review r6 §2.6): a later step goes only to the same node. */
export interface TargetPins { same(ref: string): Promise<boolean>; release(): Promise<void> }

export interface ToolBackend {
  readonly pageId: number;
  snapshot(opts: { since?: string }): Promise<unknown>;
  fullAx(): Promise<{ value: unknown; reachability: Reachability }>;
  read(opts: { limit?: number; offset?: number; ifNoneMatch?: string }): Promise<unknown>;
  navigate(url: string): Promise<unknown>;
  act(input: Record<string, unknown>): Promise<unknown>;
  wait(spec: WaitSpec): Promise<unknown>;
  currentUrl(): Promise<string>;
  /** The harness's own view of the tab around a step: its document, pages opened and downloads started so far. */
  pageState(): Promise<PageState>;
  pinTargets(refs: string[]): Promise<TargetPins>;
}

/** What the backend reads from the attempt's navigation guard. */
export type PageWatch = Pick<AttemptGuard, 'pagesOpened' | 'downloads' | 'document'>;

/** Test seam: runs between the compact snapshot and the full tree of arm R. */
export interface BackendHooks { betweenCaptures?: (take: number) => Promise<void> }

/** An MCP-like agent identity, one session per attempt (the safety gate treats it as it treats MCP agents). */
export function agentActor(attemptId: string): Actor {
  return { agent: 'wm-ablation', source: 'declared', session: `attempt-${attemptId}`, sessionSource: 'declared', transport: 'mcp-http', isolation: 'per-connection' };
}

export class WaymarkBackend implements ToolBackend {
  constructor(private readonly runtime: BrowserRuntime, readonly pageId: number, private readonly page: Page, private readonly actor: Actor, private readonly watch: PageWatch, private readonly hooks: BackendHooks = {}) {}

  private as<T>(work: () => Promise<T>): Promise<T> {
    return runAs(this.actor, work);
  }

  snapshot(opts: { since?: string }) {
    return this.as(() => this.runtime.snapshot(this.pageId, opts.since ? { since: opts.since } : {}));
  }

  /**
   * Arm R: the compact snapshot allocates refs (as L0 does); the model is shown the full tree of the same frames. The
   * document is named before and after; a version counter runs from before the snapshot to after the tree; each ref's
   * DOM node and fingerprint are taken right after the snapshot and again in the tree's capture.
   */
  fullAx() {
    return this.as(async () => {
      for (let take = 1; ; take++) {
        const docBefore = await this.watch.document();
        const version = await documentVersion(this.page);
        const snap = await this.runtime.snapshot(this.pageId) as { id: string; url: string; title: string; refs?: Record<string, unknown>; challenge?: unknown };
        const given = await fullAccessibilityTree(this.page);
        await this.hooks.betweenCaptures?.(take);
        const ax = await fullAccessibilityTree(this.page);
        const versionChanged = await version.changed();
        const sameDocument = docBefore === await this.watch.document() && this.page.url() === snap.url;
        const compact = Object.keys(snap.refs ?? {}), shown = new Set(ax.refs);
        // A ref the tree shows on another node than the one it was given to (a ref not shown at all is "missing").
        const changed = compact.filter(ref => ax.ref_nodes[ref] !== undefined && given.dom_ref_nodes[ref] !== ax.ref_nodes[ref]);
        // A ref whose meaning differs between the captures, or that has a fingerprint in one capture only.
        const semantic = compact.filter(ref => {
          const a = given.ref_semantics[ref], b = ax.ref_semantics[ref];
          return (a === undefined) !== (b === undefined) || (a !== undefined && b !== undefined && !sameSemantics(a, b));
        });
        if ((!sameDocument || changed.length || semantic.length || versionChanged) && take === 1) continue;
        const missing = compact.filter(ref => !shown.has(ref));
        const reachability: Reachability = {
          compact_refs: compact.length, shown_refs: shown.size, missing_refs: missing.slice(0, 20), frames_included: ax.frames_included.length, frames_not_included: ax.frames_not_included.length,
          same_document: sameDocument, same_entity: !changed.length, changed_refs: changed.slice(0, 20), semantic_changed_refs: semantic.slice(0, 20), document_version_changed: versionChanged,
          retaken: take > 1, comparable: !missing.length && sameDocument && !changed.length && !semantic.length && !versionChanged
        };
        const value = { snapshotId: snap.id, url: snap.url, title: snap.title, tree: ax.tree, ...(ax.frames_not_included.length ? { framesNotIncluded: ax.frames_not_included.length } : {}), ...(snap.challenge ? { challenge: snap.challenge } : {}) };
        return { value, reachability };
      }
    });
  }

  async pageState(): Promise<PageState> {
    return { document: await this.watch.document(), pages: this.watch.pagesOpened(), downloads: this.watch.downloads() };
  }

  /**
   * Pins the node each ref names now, in whichever frame has it. A ref that names no node when the call begins pins
   * nothing and is never "the same" later.
   */
  async pinTargets(refs: string[]): Promise<TargetPins> {
    const handles = new Map<string, ElementHandle>();
    const named = async (ref: string): Promise<ElementHandle | null> => {
      for (const frame of this.page.frames()) {
        // refLocator: the runtime's own way from a ref to its element; it throws before the first snapshot of a browser.
        const [handle] = await Promise.resolve().then(() => refLocator(frame, ref).elementHandles()).catch(() => []);
        if (handle) return handle;
      }
      return null;
    };
    for (const ref of refs) { const handle = await named(ref); if (handle) handles.set(ref, handle); }
    return {
      same: async ref => {
        const handle = handles.get(ref);
        if (!handle) return false;
        const now = await named(ref);
        try { return now !== null && await handle.evaluate((node, other) => (node as Element).isConnected && node === other, now); } catch { return false; } finally { await now?.dispose().catch(() => undefined); }
      },
      release: async () => { await Promise.all([...handles.values()].map(handle => handle.dispose().catch(() => undefined))); }
    };
  }

  read(opts: { limit?: number; offset?: number; ifNoneMatch?: string }) {
    return this.as(() => this.runtime.read(this.pageId, opts.limit, 'text', { offset: opts.offset, ifNoneMatch: opts.ifNoneMatch }));
  }

  /** A relative address resolves against the tab, as the origin check before the dispatch reads it (toolExec.checkOrigins). */
  navigate(url: string) {
    return this.as(() => this.runtime.navigateAction(this.pageId, 'url', new URL(url, this.page.url()).href));
  }

  act(input: Record<string, unknown>) {
    return this.as(() => this.runtime.act({ ...input, page: this.pageId } as never));
  }

  wait(spec: WaitSpec) {
    return this.as(() => this.runtime.wait(this.pageId, spec));
  }

  async currentUrl(): Promise<string> {
    return this.page.url();
  }
}
