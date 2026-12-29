import { createHash } from 'node:crypto';
import type { Frame, Page } from 'playwright-core';
import type { RefInfo } from '../../core/options.js';
import type { ResolvedTargetFacts } from '../../core/safetyTypes.js';
import { WaymarkError } from '../../errors.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from './deepDom.js';
import { evalInIsolatedWorld, focusedFrame, frameOf, hasTargetQuery, mergeTargetQuery } from './isolatedTarget.js';
import { evalInRefWorld, REGISTRY_SOURCE } from './refWorld.js';
import { CONTROL_SOURCE } from './targetPool.js';
import { buildTargetFactsExpr, toldRowExpr } from './targetFacts.js';
import { POINTED, type ActOn } from '../session/actTypes.js';

export interface RefFingerprint {
  ref: string;
  role: string;
  name: string;
  nameHash: string;
  snapshotId: string;
  /** Frame index the ref lives in (0/undefined = main document), as captured by the snapshot. */
  frame?: number;
}

export interface PageObservation {
  pageId: number;
  rev: number;
  snapshotId?: string;
  documentId?: string;
  url: string;
  hash?: string;
  updatedAt: number;
  refs: Map<string, RefFingerprint>;
}

/** A hash over what a snapshot line says of each control: its kind, name, value and state, in document order. */
const CONTROL_STATE_JS = `(() => {${REGISTRY_SOURCE}
    ${DEEP_DOM_SOURCE}
    ${DEEP_TEXT_SOURCE}
    ${CONTROL_SOURCE}
    const STATES = ['aria-label', 'aria-expanded', 'aria-selected', 'aria-checked', 'aria-pressed', 'aria-current', 'aria-disabled', 'aria-valuenow', 'href'];
    let hash = 0x811c9dc5;
    const mix = text => { for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193); };
    for (const el of deepAll(document, el => registry.of.has(el) || el.matches(CONTROLS + ',h1,h2,h3,[contenteditable]'))) {
      if (!el.getClientRects().length) continue;
      const flags = [el.disabled, el.checked, el.open, el.readOnly].map(flag => flag ? 1 : 0).join('');
      mix([el.localName, flags, ...STATES.map(name => el.getAttribute(name) || ''), 'value' in el ? String(el.value) : '', shownText(el).slice(0, 200)].join('|') + ';');
    }
    return String(hash >>> 0);
  })()`;

export function hashLabel(text: string): string {
  return createHash('sha256').update(text.trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex').slice(0, 12);
}

/**
 * Tracks per-page observation revisions and ref semantic fingerprints,
 * and runs isolated-world probes that change nothing to prevent stale clicks,
 * React/Vue recycled-DOM drift, and transparent-overlay clickjacking.
 */
export class ObservationTracker {
  private pages = new Map<number, PageObservation>();
  /** The live Frame a snapshot ref was captured in (the executor acts in that same Frame object). */
  private frameOfRef?: (pageId: number, ref: string) => Frame | undefined;

  setFrameResolver(resolve?: (pageId: number, ref: string) => Frame | undefined): void {
    this.frameOfRef = resolve;
  }
  frameOf(pageId: number, ref: string): Frame | undefined { return this.frameOfRef?.(pageId, ref); }
  private sessionLatest = new Map<string, string>();

  get(pageId: number): PageObservation | undefined {
    return this.pages.get(pageId);
  }

  recordSnapshot(
    sessionKey: string | undefined,
    pageId: number,
    meta: { snapshotId: string; documentId?: string; url: string; hash: string; refs: Map<string, RefInfo> }
  ): PageObservation {
    const prev = this.pages.get(pageId);
    const rev = (prev?.rev ?? 0) + 1;
    const refs = new Map<string, RefFingerprint>();
    for (const [ref, info] of meta.refs) {
      refs.set(ref, {
        ref,
        role: info.role,
        name: info.name,
        nameHash: hashLabel(`${info.role}:${info.name}`),
        snapshotId: meta.snapshotId,
        frame: info.frame
      });
    }
    const next: PageObservation = {
      pageId, rev, snapshotId: meta.snapshotId, documentId: meta.documentId,
      url: meta.url, hash: meta.hash, updatedAt: Date.now(), refs
    };
    this.pages.set(pageId, next);
    if (sessionKey) this.sessionLatest.set(`${sessionKey}\0${pageId}`, meta.snapshotId);
    return next;
  }

  recordNavigation(pageId: number, url: string): void {
    const prev = this.pages.get(pageId);
    this.pages.set(pageId, {
      pageId, rev: (prev?.rev ?? 0) + 1, url, updatedAt: Date.now(), refs: new Map()
    });
  }

  forgetPage(pageId: number): void {
    this.pages.delete(pageId);
    const suffix = `\0${pageId}`;
    for (const k of [...this.sessionLatest.keys()]) if (k.endsWith(suffix)) this.sessionLatest.delete(k);
  }

  checkExpectedSnapshot(sessionKey: string | undefined, pageId: number, expected?: string, currentUrl?: string): void {
    if (!expected) return;
    const obs = this.pages.get(pageId);
    if (!obs?.snapshotId) {
      throw new WaymarkError('SNAPSHOT_STALE', `No active snapshot recorded for page ${pageId}; call snapshot first.`, {
        page: pageId, expected, latestSnapshotId: undefined, rev: obs?.rev ?? 0
      });
    }
    const wanted = expected === 'last' && sessionKey ? this.sessionLatest.get(`${sessionKey}\0${pageId}`) : expected;
    if (wanted && wanted !== obs.snapshotId) {
      throw new WaymarkError('SNAPSHOT_STALE', `Page ${pageId} snapshot moved from ${wanted} to ${obs.snapshotId}; take a fresh snapshot before acting.`, {
        page: pageId, expected: wanted, latestSnapshotId: obs.snapshotId, rev: obs.rev
      });
    }
    if (currentUrl && obs.url && stripHash(currentUrl) !== stripHash(obs.url)) {
      throw new WaymarkError('SNAPSHOT_STALE', `Page ${pageId} navigated after snapshot ${obs.snapshotId}; take a fresh snapshot before acting.`, {
        page: pageId, expected: wanted ?? expected, latestSnapshotId: obs.snapshotId, rev: obs.rev, url: currentUrl
      });
    }
  }

  async probeTargetFacts(
    page: Page,
    input: ActOn,
    refInfo?: RefInfo,
    protectedLogin = false
  ): Promise<ResolvedTargetFacts> {
    const query = !input.ref && hasTargetQuery(input) ? mergeTargetQuery(input) : undefined;
    const point = input.kind === 'drag' ? (typeof input.to === 'object' ? input.to : input.from) : input.at;
    // Keyboard-style writes without a target go to the focused element, so that element is the one assessed.
    const focusedWrite = ['press', 'type', 'paste'].includes(input.kind) && !input.ref && !query && !point;
    const expr = buildTargetFactsExpr({ ref: input.ref, query, useActiveElement: focusedWrite, point, offset: input.offset, control: Boolean(input.at) });
    try {
      // Probe in the document the action will reach: a ref's own Frame, the query's frame, or for keyboard writes
      // the frame that holds focus. Never the main document by default.
      const frame = focusedWrite ? await focusedFrame(page)
        : input.ref ? this.frameOfRef?.(input.page, input.ref) ?? refInfo?.frame ?? this.pages.get(input.page)?.refs.get(input.ref)?.frame
          : query?.frame;
      const result = await evalInRefWorld<ResolvedTargetFacts>(frameOf(page, frame), expr);
      const label = [result.visibleText, result.name, result.ariaLabel].filter(Boolean).join(' ');
      return {
        ...result,
        ref: input.ref ?? result.ref,
        protectedLogin,
        url: page.url(),
        nameHash: label ? hashLabel(`${result.role ?? result.tag ?? ''}:${label}`) : undefined
      };
    } catch (error) {
      if (focusedWrite) throw error;
      return { found: false, ref: input.ref, protectedLogin, url: page.url() };
    }
  }

  /**
   * Checks semantic drift before write execution or right after user confirmation (TOCTOU guard).
   * Compares live element identity against both the snapshot fingerprint and pre-confirm facts. `known`: facts read a
   * moment ago, which are not read again.
   */
  async verifyTargetIntegrity(
    page: Page,
    pageId: number,
    input: ActOn,
    priorFacts?: ResolvedTargetFacts,
    known?: ResolvedTargetFacts
  ): Promise<ResolvedTargetFacts> {
    const obs = this.pages.get(pageId);
    const fp = input.ref ? obs?.refs.get(input.ref) : undefined;
    const live = known ?? await this.probeTargetFacts(page, input, undefined, Boolean(priorFacts?.protectedLogin));
    if (priorFacts?.frameUrl && live.frameUrl && live.frameUrl !== priorFacts.frameUrl) {
      throw new WaymarkError('TARGET_DRIFT', 'The target frame changed before execution.', {
        page: pageId, ref: input.ref, reason: 'frame_changed'
      });
    }
    if (priorFacts?.documentId && live.documentId && priorFacts.documentId !== live.documentId) {
      throw new WaymarkError('TARGET_DRIFT', `Page ${pageId} replaced its document before ${input.kind} could run.`, {
        page: pageId, ref: input.ref, reason: 'document_changed'
      });
    }
    if (priorFacts?.found && !live.found) {
      throw new WaymarkError('TARGET_DRIFT', `Target for ${input.kind} disappeared before execution.`, {
        page: pageId, ref: input.ref, reason: 'target_gone'
      });
    }
    if (priorFacts?.found && live.found && priorFacts.tag && live.tag && priorFacts.tag !== live.tag) {
      throw new WaymarkError('TARGET_DRIFT', `Target element changed from <${priorFacts.tag}> to <${live.tag}> before execution.`, {
        page: pageId, ref: input.ref, reason: 'tag_changed'
      });
    }
    if (priorFacts?.nameHash && live.nameHash && priorFacts.nameHash !== live.nameHash) {
      throw new WaymarkError('TARGET_DRIFT', `Target label changed before ${input.kind} could run.`, {
        page: pageId, ref: input.ref, reason: 'label_changed', before: priorFacts.visibleText || priorFacts.name, after: live.visibleText || live.name
      });
    }
    if (fp && live.found && fp.name && !fp.name.startsWith('(')) {
      // The snapshot named the ref with nameOf(); the probe re-reads that same name plus the visible text. An editable
      // field's own text changes as it is typed into, so it is judged only when it has a name besides its text.
      const snapText = fp.name.trim().toLowerCase();
      const named = live.host ?? live; // with an offset the facts describe the element at the point, the ref its host
      const judged = !named.isEditable || Boolean(named.stableName);
      const liveNames = [named.accName, named.isEditable ? named.stableName : named.visibleText].map(t => (t ?? '').trim().toLowerCase()).filter(Boolean);
      const agrees = (t: string) => t.includes(snapText) || snapText.includes(t);
      if (judged && snapText && liveNames.length && !liveNames.some(agrees)) {
        throw new WaymarkError('TARGET_DRIFT', `Ref ${fp.ref} now points to "${live.visibleText || live.name}" instead of snapshotted "${fp.name}".`, {
          page: pageId, ref: fp.ref, reason: 'recycled_dom_node', expected: fp.name, actual: live.visibleText || live.name
        });
      }
    }
    if (input.ref && live.row && !['scroll', 'copy'].includes(input.kind)) {
      const { was, now } = live.row, name = live.accName || live.name;
      await evalInRefWorld(frameOf(page, this.frameOf(pageId, input.ref)), toldRowExpr(input.ref)).catch(() => undefined);
      throw new WaymarkError('TARGET_DRIFT', `Ref ${input.ref}${name ? ` (${JSON.stringify(name.slice(0, 60))})` : ''} stood beside ${JSON.stringify(was)}, and the page has put something else into that place: ${JSON.stringify(now)}. Nothing was sent. Take a fresh snapshot, or repeat the action if this is the one you mean.`, {
        page: pageId, ref: input.ref, reason: 'recycled_dom_node', expected: was, actual: now
      });
    }
    // A pointer finds the part of its target that is free, and is not sent where there is none (checkCover).
    if (live.found && live.occluded && (input.offset || !POINTED.has(input.kind))) {
      throw new WaymarkError('TARGET_DRIFT', `Target for ${input.kind} is occluded by another element at its click point.`, {
        page: pageId, ref: input.ref, reason: 'occluded'
      });
    }
    return live;
  }

  /**
   * Capture lightweight progress metrics (url + scroll offsets + active element) in IsolatedWorld. `controls` adds the
   * state of the page's controls and headings, which the snapshot taken for `changes` covers otherwise (#154): one hash
   * for the page and one for the frame acted in. It reads only, and no value leaves the page.
   * `textHash` covers the focused element too, `contentHash` leaves it out. `docId` names the document: every load has
   * its own time origin, and a history entry or fragment within one document keeps it.
   */
  async readProgressSnapshot(page: Page, controls?: { frame?: Frame | number }): Promise<{ url: string; docId: string; scrollY: number; scrollX: number; scrollH: number; textHash: string; contentHash: string }> {
    try {
      const { result } = await evalInIsolatedWorld<{ docId: string; scrollY: number; scrollX: number; scrollH: number; focus: string; text: string }>(
        page,
        undefined,
        `(() => {
          ${DEEP_DOM_SOURCE}
          ${DEEP_TEXT_SOURCE}
          const se = document.scrollingElement || document.documentElement;
          let ae = document.activeElement;
          while (ae && ae.shadowRoot && ae.shadowRoot.activeElement) ae = ae.shadowRoot.activeElement;
          const val = ae && 'value' in ae ? String(ae.value || '').slice(0, 80) : '';
          const txt = (document.body ? deepText(document.body) : '').replace(/\\s+/g, ' ').slice(0, 1200);
          return {
            docId: String(performance.timeOrigin),
            scrollY: Math.round(se ? se.scrollTop : window.scrollY || 0),
            scrollX: Math.round(se ? se.scrollLeft : window.scrollX || 0),
            scrollH: Math.round(se ? se.scrollHeight : 0),
            focus: ae ? ae.tagName + ':' + val : '',
            text: txt
          };
        })()`
      );
      const state = !controls ? [] : await Promise.all([undefined, ...(controls.frame ? [controls.frame] : [])].map(frame => evalInRefWorld<string>(frameOf(page, frame), CONTROL_STATE_JS).catch(() => '')));
      return { url: page.url(), docId: result.docId, scrollY: result.scrollY, scrollX: result.scrollX, scrollH: result.scrollH, textHash: hashLabel([result.focus, result.text, ...state].join('|')), contentHash: hashLabel([result.text, ...state].join('|')) };
    } catch {
      return { url: page.url(), docId: '', scrollY: 0, scrollX: 0, scrollH: 0, textHash: '', contentHash: '' };
    }
  }
}

function stripHash(url: string): string {
  const i = url.indexOf('#');
  return i >= 0 ? url.slice(0, i) : url;
}
